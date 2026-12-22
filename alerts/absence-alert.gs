/**
 * ThinkUp 미등원 알림 (Google Apps Script)
 * 학년별 마감 시각이 지나도 입실 기록이 없는 "오늘 올 학생"을 카카오톡 '나와의 채팅'으로 보냅니다.
 * 설치 방법: alerts/README.md
 * 카카오 키는 이 파일에 적지 말고 [프로젝트 설정 > 스크립트 속성]에만 넣으세요.
 */
const DEADLINES = { '중1': '17:00', '중2': '18:00', '중3': '19:00' };
const RETRY_MINUTES = 60;   // 마감 후 이 시간 동안만 확인·재시도 (밤늦게 뒤늦은 알림 방지)
const TIME_ZONE = 'Asia/Seoul';
const FIRESTORE = 'https://firestore.googleapis.com/v1/projects/thinkup-attendance-84726/databases/(default)/documents/';
const LINK_URL = 'https://thinkup.kr/teacher/';
const KAKAO_TEXT_LIMIT = 200;

// ── 5분마다 자동 실행 ────────────────────────────────────────────────────────
function checkAbsences() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const now = clock_();
    const props = PropertiesService.getScriptProperties();
    Object.keys(DEADLINES).forEach(grade => {
      const late = now.minutes - toMinutes_(DEADLINES[grade]);
      if (late < 0 || late >= RETRY_MINUTES) return;
      if (props.getProperty('DONE_' + grade) === now.date) return;
      try {
        // 결석자가 없는 날에도 토큰을 갱신해 카카오 연결이 만료되지 않게 합니다.
        const token = kakaoAccessToken_();
        const messages = buildMessages_(grade, findAbsent_(grade, now));
        // 여러 통 중 일부만 성공했을 때 재시도에서 중복 발송하지 않도록 진행 상황을 저장합니다.
        const progressKey = 'PROGRESS_' + grade;
        const saved = JSON.parse(props.getProperty(progressKey) || 'null');
        const queue = saved && saved.date === now.date ? saved.queue : messages;
        while (queue.length) {
          sendKakao_(token, queue[0]);
          queue.shift();
          props.setProperty(progressKey, JSON.stringify({ date: now.date, queue }));
        }
        props.deleteProperty(progressKey);
        props.setProperty('DONE_' + grade, now.date);
      } catch (error) {
        console.error(grade, error);
        reportFailure_(grade, now.date, error);
      }
    });
  } finally {
    lock.releaseLock();
  }
}

// 발송하지 않고 지금 기준 미등원 학생만 실행 로그에서 확인합니다.
function previewToday() {
  const now = clock_();
  Object.keys(DEADLINES).forEach(grade => {
    const result = findAbsent_(grade, now);
    console.log(`${grade} 예정 ${result.expected}명 / 미등원 ${result.absent.length}명: ${result.absent.map(s => s.name).join(', ')}`);
  });
}

// ── 출석 확인 ────────────────────────────────────────────────────────────────
function findAbsent_(grade, now) {
  const doc = fetchJson_(FIRESTORE + 'timetable/expected_attendance');
  const days = fromFields_(doc.fields).days;
  if (!days) throw new Error('등원 예정 명단을 읽지 못했습니다.');
  const expected = (days[now.day] || []).filter(s => s.grade === grade);
  const arrived = {};
  let anyone = false;
  let pageToken = '';
  do {
    const page = fetchJson_(FIRESTORE + `attendance/${now.date}/students?pageSize=300` +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''));
    (page.documents || []).forEach(d => {
      const record = fromFields_(d.fields);
      if (record.checkIn || record.manualComplete) {
        arrived[normalizeCode_(d.name.split('/').pop())] = true;
        anyone = true;
      }
    });
    pageToken = page.nextPageToken || '';
  } while (pageToken);
  return {
    expected: expected.length,
    absent: expected.filter(s => !arrived[normalizeCode_(s.code)]),
    noRecords: !anyone
  };
}

function buildMessages_(grade, result) {
  if (!result.absent.length) return [];
  const head = `[ThinkUp] ${grade} 미등원 ${result.absent.length}명\n${DEADLINES[grade]}까지 입실 기록 없음 (예정 ${result.expected}명)` +
    (result.noRecords ? '\n※ 오늘 전체 입실 기록이 없습니다. 휴원일이면 무시하세요.' : '');
  const messages = [];
  let text = head + '\n\n';
  let first = true;
  result.absent.forEach(s => {
    const piece = (first ? '' : ', ') + s.name;
    if (text.length + piece.length > KAKAO_TEXT_LIMIT) {
      messages.push(text);
      text = `[ThinkUp] ${grade} 미등원 (이어서)\n\n${s.name}`;
    } else {
      text += piece;
    }
    first = false;
  });
  messages.push(text);
  return messages;
}

// ── 카카오톡 ─────────────────────────────────────────────────────────────────
function kakaoAccessToken_() {
  const refreshToken = PropertiesService.getScriptProperties().getProperty('KAKAO_REFRESH_TOKEN');
  if (!refreshToken) throw new Error('카카오 연결이 필요합니다. 웹 앱 주소를 열어 연결해주세요.');
  return requestToken_({ grant_type: 'refresh_token', refresh_token: refreshToken });
}

function requestToken_(params) {
  const props = PropertiesService.getScriptProperties();
  const payload = Object.assign({ client_id: requiredProperty_('KAKAO_REST_KEY') }, params);
  const secret = props.getProperty('KAKAO_CLIENT_SECRET');
  if (secret) payload.client_secret = secret;
  const token = fetchJson_('https://kauth.kakao.com/oauth/token', { method: 'post', payload });
  // 새 refresh token은 만료가 가까울 때만 내려옵니다.
  if (token.refresh_token) props.setProperty('KAKAO_REFRESH_TOKEN', token.refresh_token);
  return token.access_token;
}

function sendKakao_(accessToken, text) {
  const result = fetchJson_('https://kapi.kakao.com/v2/api/talk/memo/default/send', {
    method: 'post',
    headers: { Authorization: 'Bearer ' + accessToken },
    payload: {
      template_object: JSON.stringify({
        object_type: 'text',
        text,
        link: { web_url: LINK_URL, mobile_web_url: LINK_URL },
        button_title: '출석 현황 보기'
      })
    }
  });
  if (result.result_code !== 0) throw new Error('카카오톡 발송 실패: ' + JSON.stringify(result));
}

// 카카오톡이 막히면 조용히 누락되지 않도록 본인 Gmail로 하루 한 번 알립니다.
function reportFailure_(grade, date, error) {
  const props = PropertiesService.getScriptProperties();
  const key = 'FAILED_' + grade;
  if (props.getProperty(key) === date) return;
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), `[ThinkUp] ${grade} 미등원 알림 오류`,
    `${grade} 미등원 확인 또는 카카오톡 발송에 실패했습니다. ${RETRY_MINUTES}분 동안 자동으로 다시 시도합니다.\n` +
    `출석 현황을 직접 확인해주세요: ${LINK_URL}\n\n오류: ${error.message}`);
  props.setProperty(key, date);
}

// ── 최초 연결 화면 (웹 앱) ───────────────────────────────────────────────────
function doGet(e) {
  const props = PropertiesService.getScriptProperties();
  const query = (e && e.parameter) || {};
  try {
    if (query.error) throw new Error(query.error_description || query.error);
    if (query.code) {
      const state = props.getProperty('OAUTH_STATE');
      if (!state || query.state !== state) throw new Error('연결 요청이 만료되었습니다. 웹 앱 주소를 다시 열어주세요.');
      props.deleteProperty('OAUTH_STATE');
      const token = requestToken_({
        grant_type: 'authorization_code', code: query.code, redirect_uri: requiredProperty_('OAUTH_REDIRECT')
      });
      sendKakao_(token, '[ThinkUp] 미등원 알림이 연결되었습니다.\n' +
        Object.keys(DEADLINES).map(g => `${g} ${DEADLINES[g]}`).join(' / '));
      installTrigger_();
      return page_('<h2>연결 완료</h2><p>카카오톡 나와의 채팅에서 테스트 메시지를 확인하세요. 자동 알림이 켜졌습니다.</p>');
    }
    const redirect = ScriptApp.getService().getUrl();
    const state = Utilities.getUuid();
    props.setProperties({ OAUTH_STATE: state, OAUTH_REDIRECT: redirect });
    const url = 'https://kauth.kakao.com/oauth/authorize?response_type=code&scope=talk_message' +
      '&client_id=' + encodeURIComponent(requiredProperty_('KAKAO_REST_KEY')) +
      '&redirect_uri=' + encodeURIComponent(redirect) + '&state=' + state;
    return page_(`<h2>ThinkUp 미등원 알림</h2><p>1. 이 주소를 카카오 앱의 리다이렉트 URI에 등록하세요.</p><p><code>${escape_(redirect)}</code></p>` +
      `<p>2. <a target="_top" href="${escape_(url)}">카카오톡 연결하기</a></p>`);
  } catch (error) {
    return page_(`<h2>연결하지 못했습니다</h2><p>${escape_(error.message)}</p>`);
  }
}

function installTrigger_() {
  stopAlerts();
  ScriptApp.newTrigger('checkAbsences').timeBased().everyMinutes(5).create();
}

// 알림을 끄려면 이 함수를 실행하세요. 다시 켜려면 웹 앱에서 재연결합니다.
function stopAlerts() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkAbsences')
    .forEach(t => ScriptApp.deleteTrigger(t));
}

// ── 공통 ─────────────────────────────────────────────────────────────────────
function clock_() {
  const [date, time, weekday] = Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd|HH:mm|u').split('|');
  return { date, minutes: toMinutes_(time), day: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'][Number(weekday) - 1] };
}

function toMinutes_(time) {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

function normalizeCode_(code) { return String(code || '').padStart(4, '0'); }

function requiredProperty_(name) {
  const value = PropertiesService.getScriptProperties().getProperty(name);
  if (!value) throw new Error(`스크립트 속성 ${name} 값이 없습니다.`);
  return value;
}

function fetchJson_(url, options) {
  const response = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, options));
  const status = response.getResponseCode();
  const body = response.getContentText();
  if (status !== 200) throw new Error(`${url.split('?')[0]} 응답 ${status}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

function fromFields_(fields) {
  const out = {};
  Object.keys(fields || {}).forEach(k => { out[k] = fromValue_(fields[k]); });
  return out;
}

function fromValue_(v) {
  if (v.mapValue) return fromFields_(v.mapValue.fields);
  if (v.arrayValue) return (v.arrayValue.values || []).map(fromValue_);
  if ('integerValue' in v) return Number(v.integerValue);
  return Object.values(v)[0];
}

function escape_(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function page_(html) {
  return HtmlService.createHtmlOutput(`<div style="font-family:sans-serif;max-width:640px;margin:40px auto;line-height:1.6;word-break:break-all">${html}</div>`)
    .setTitle('ThinkUp 미등원 알림');
}
