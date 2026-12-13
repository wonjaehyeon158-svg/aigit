// [포크] 슬랙 ↔ AIGIT 다리 — 컨트롤타워의 Slack/Supabase 큐와 이 PC의 대화방을 잇는다.
// office-sync.mjs와 같은 모양: 방이 바뀌면 nudge, 바깥은 정해진 주기로 확인, 실패하면 쉰다.
//
// 방향 1 — 슬랙 → 방: 컨트롤타워 GET /api/bridge/tasks를 확인해 새 todo 작업을
//   설정된 방에 올린다 (서버의 주인 열쇠 exec로 /api/rooms/{id}/tell).
// 방향 2 — 방 → 슬랙: 설정된 방이 done이 되면 마지막 글들을 요약해
//   POST /api/bridge/report로 보내고, 타워가 슬랙에 올린다.
//
// 다리는 이 PC에서만 돌아가고, 기본값은 끔이다. 켜려면 ~/.agenttalk/config.json에:
//   "slack": { "enabled": true, "towerUrl": "https://research-control-tower.vercel.app",
//              "roomId": "abcdef01", "secret": "<BRIDGE_SECRET과 같은 값>" }
// secret은 설정 파일에만 두고, 저장소·화면·로그에 적지 않는다.
// PC가 꺼지면 동기화만 멈춘다. 일은 Supabase 큐에 남아 있어 켜지면 따라잡는다.
// 본 작업은 주인 방(done 전이) 한 곳만 보고하고, 방 글은 요약으로만 보낸다.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const STATE_FILE = 'slack-bridge.json'
const TASK_SEEN_MAX = 200
const SUMMARY_MSGS = 8
const SUMMARY_MAX = 3000

function loadState(home) {
  try { const s = JSON.parse(fs.readFileSync(path.join(home, STATE_FILE), 'utf8')); return { seen: Array.isArray(s.seen) ? s.seen : [], reported: Array.isArray(s.reported) ? s.reported : [] } } catch { return { seen: [], reported: [] } }
}
function saveState(home, st) {
  try { const f = path.join(home, STATE_FILE); fs.writeFileSync(f + '.tmp', JSON.stringify({ seen: st.seen.slice(-TASK_SEEN_MAX), reported: st.reported.slice(-100), at: Date.now() }), { mode: 0o600 }); fs.renameSync(f + '.tmp', f) } catch {}
}
const summaryOf = (r) => {
  const lines = (r.messages || []).slice(-SUMMARY_MSGS).map((m) => `${m.from || m.by || '?'}: ${(m.text || '').trim()}`).filter((x) => x.length > 2)
  let s = lines.join('\n')
  if (s.length > SUMMARY_MAX) s = s.slice(0, SUMMARY_MAX) + '…'
  return s
}

/** 동기화를 시작한다. rooms(): 지금 방 목록, exec(path, body): 이 서버에 주인으로 요청 → 결과 JSON(실패는 throw) */
export function startSlackSync({ rooms, exec, cfg = {}, home = os.homedir(), fetchImpl = fetch, log = console.error, timers = { setTimeout, clearTimeout } }) {
  const tower = String(cfg.towerUrl || '').replace(/\/$/, '')
  const roomId = String(cfg.roomId || '')
  const secret = String(cfg.secret || '')
  const pollMs = Math.max(10000, Number(cfg.pollMs) || 30000)
  const st = loadState(home)
  const seen = new Set(st.seen), reported = new Set(st.reported)
  let timer = null, busy = false, stopped = false, fails = 0, offSaid = false, holdUntil = 0, lastPoll = 0, lastRoomCheck = 0
  const enabled = cfg.enabled === true && tower && /^[0-9a-f]{8}$/.test(roomId) && secret
  const schedule = (ms) => { if (stopped) return; timers.clearTimeout(timer); timer = timers.setTimeout(tick, ms) }
  const hold = (ms) => { holdUntil = Date.now() + ms; return ms }
  const headers = { 'x-bridge-secret': secret, accept: 'application/json' }

  async function pollTasks() {
    const res = await fetchImpl(`${tower}/api/bridge/tasks`, { headers, signal: AbortSignal.timeout(20000) })
    if (res.status === 401) { if (!offSaid) { log('슬랙 다리: BRIDGE_SECRET이 맞지 않습니다. config.json의 slack.secret과 Vercel의 BRIDGE_SECRET을 확인해 주세요'); offSaid = true }; return { holdMs: 60000 } }
    if (res.status === 404) { if (!offSaid) { log('슬랙 다리: 타워에 /api/bridge/tasks가 없습니다. 타워를 재배포했는지 확인해 주세요'); offSaid = true }; return { holdMs: 60000 } }
    if (res.status === 429) return { holdMs: 60000 }
    if (!res.ok) throw new Error(`tasks HTTP ${res.status}`)
    const j = await res.json().catch(() => null)
    const tasks = Array.isArray(j?.tasks) ? j.tasks : []
    const room = rooms().find((r) => r.id === roomId)
    if (!room) { if (!offSaid) { log('슬랙 다리: 설정한 방이 없습니다. slack.roomId를 확인해 주세요'); offSaid = true }; return {} }
    if (room.status === 'done' || room.archived) return {} // 끝난 방에는 새 작업을 올리지 않는다
    let posted = 0
    for (const t of tasks) {
      if (!t?.id || seen.has(t.id)) continue
      const text = `새 작업 — ${String(t.title || '무제').slice(0, 200)}\n${String(t.brief_md || '').slice(0, 1500)}`.trim()
      await exec(`/api/rooms/${roomId}/tell`, { text })
      seen.add(t.id); posted++
    }
    if (posted) saveState(home, { seen: [...seen], reported: [...reported] })
    return {}
  }

  async function checkRoomDone() {
    const room = rooms().find((r) => r.id === roomId)
    if (!room || room.status !== 'done' || reported.has(room.id)) return {}
    const res = await fetchImpl(`${tower}/api/bridge/report`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ roomId: room.id, title: room.title || '', summary: summaryOf(room) }), signal: AbortSignal.timeout(20000) })
    if (res.status === 401) { if (!offSaid) { log('슬랙 다리: BRIDGE_SECRET이 맞지 않습니다'); offSaid = true }; return { holdMs: 60000 } }
    if (!res.ok) throw new Error(`report HTTP ${res.status}`)
    reported.add(room.id); saveState(home, { seen: [...seen], reported: [...reported] })
    return {}
  }

  async function tick() {
    if (busy || stopped) return; busy = true
    let next = pollMs
    try {
      if (!enabled) { if (!offSaid) { log('슬랙 다리: config.json의 slack.enabled가 꺼져 있어 쉽니다'); offSaid = true }; next = 60000 }
      else {
        offSaid = false; fails = 0; holdUntil = 0
        const a = await pollTasks(); lastPoll = Date.now()
        if (a.holdMs) next = hold(a.holdMs)
        else { const b = await checkRoomDone(); lastRoomCheck = Date.now(); if (b.holdMs) next = hold(b.holdMs) }
      }
    } catch (e) { fails++; next = hold(Math.min(60000, 5000 * 2 ** Math.min(fails, 4))); if (fails === 1 || fails % 10 === 0) log('슬랙 다리 실패', e.message) }
    finally { busy = false }
    schedule(next)
  }
  schedule(1000)
  return {
    nudge() { if (!busy && !stopped && enabled && Date.now() >= holdUntil) { const gap = Date.now() - Math.max(lastPoll, lastRoomCheck); schedule(gap > 4000 ? 200 : 4000 - gap) } }, // 방이 바뀌었을 때 — 4초에 한 번까지
    stop() { stopped = true; timers.clearTimeout(timer) },
    state: () => ({ enabled: !!enabled, fails, seen: seen.size, reported: reported.size }),
  }
}
