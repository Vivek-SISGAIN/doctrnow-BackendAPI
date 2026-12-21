const WINDOW_MS = 96 * 60 * 60 * 1000;
const MAX_MESSAGES = 5;

function remainingMessages(session) {
    const remaining = session.postMessageLimit - session.patientPostMessageCount;
    if (session.status !== "COMPLETED") return Math.max(0, remaining);
    const end = new Date(session.endedAt).getTime();
    if (!Number.isFinite(end) || Date.now() >= end + WINDOW_MS) return 0;
    return Math.max(0, Math.min(MAX_MESSAGES, session.postMessageLimit) - session.patientPostMessageCount);
}

module.exports = { WINDOW_MS, MAX_MESSAGES, remainingMessages };
