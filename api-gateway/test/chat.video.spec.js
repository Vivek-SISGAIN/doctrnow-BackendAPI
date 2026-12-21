jest.mock('../../services/video-chat-service/src/models/consultationSession.model', () => ({
  updateOne: jest.fn(), findOne: jest.fn(), findOneAndUpdate: jest.fn(),
}));
jest.mock('../../services/video-chat-service/src/service/conversation.service', () => ({ validateParticipantAccess: jest.fn().mockResolvedValue({ participants: [] }) }));
jest.mock('../../services/video-chat-service/src/service/systemMessage.service', () => ({
  insertSystemMessage: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../services/video-chat-service/src/utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(),
}));
jest.mock('../../services/video-chat-service/src/realtime/socket', () => ({
  getIO: jest.fn(),
}));

const model = require('../../services/video-chat-service/src/models/consultationSession.model');
const { endChatSession } = require('../../services/video-chat-service/src/service/consultationSession.service');
const { getIO } = require('../../services/video-chat-service/src/realtime/socket');
const emit = jest.fn();
const session = { _id: 's', consultationId: 'c', conversationId: 'room', status: 'ACTIVE' };
const query = result => ({ lean: async () => result });

beforeEach(() => {
  model.findOne.mockReturnValue(query(session));
  model.findOneAndUpdate.mockImplementation((filter, update) => query({ ...session, ...update.$set }));
  getIO.mockReturnValue({ to: () => ({ emit }) });
});

test.each([['COMPLETED', 5], ['CANCELLED', 0], ['PATIENT_NO_SHOW', 0]])(
  '%s sets the correct patient follow-up allowance', async (status, limit) => {
    const result = await endChatSession('c', status, 5);
    expect(result).toMatchObject({ status, postMessageLimit: limit, endedAt: expect.any(Date) });
    expect(emit).toHaveBeenCalledWith('session_updated', expect.objectContaining({
      sessionStatus: status, consultationId: 'c', chatEnabled: status !== 'CANCELLED',
      remainingPatientMessages: status === 'COMPLETED' ? 5 : null,
    }));
  }
);

test('duplicate end cannot reset messages already used', async () => {
  const existing = { ...session, status: 'COMPLETED', patientPostMessageCount: 2 };
  model.findOne.mockReturnValue(query(existing));
  await expect(endChatSession('c', 'COMPLETED', 5)).resolves.toEqual(existing);
  expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
});

test('unknown terminal status cannot close chat', async () => {
  await expect(endChatSession('c', 'INVALID')).rejects.toThrow(/invalid end status/i);
  expect(model.findOneAndUpdate).not.toHaveBeenCalled();
});

jest.mock('../../services/video-chat-service/src/models/message.model', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../../services/video-chat-service/src/models/conversation.model', () => ({ findByIdAndUpdate: jest.fn() }));
jest.mock('../../services/video-chat-service/src/service/notificationPublisher.service', () => ({ resolveDisplayName: jest.fn() }));
jest.mock('../../services/video-chat-service/src/utils/rateLimiter', () => ({ checkRateLimit: jest.fn() }));
const messages = require('../../services/video-chat-service/src/service/message.service');
const Message = require('../../services/video-chat-service/src/models/message.model');
const { getSessionInfo } = require('../../services/video-chat-service/src/service/consultationSession.service');

describe('follow-up chat', () => {
  const now = Date.UTC(2026, 11, 21, 12);
  const windowMs = 96 * 3600000;
  const info = requesterRole => getSessionInfo({ consultationId: 'c', requesterId: 'user', requesterRole });
  const send = senderRole => messages.sendMessage({
    consultationId: 'c', conversationId: 'room', senderId: 'user', senderRole, content: 'hello',
  });
  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
  test.each([[windowMs, 0], [windowMs + 1, 0], [1, 5]])(
    'read-only after %i ms and %i patient messages', async (age, count) => {
      model.findOne.mockReturnValue(query({ ...session, status: 'COMPLETED', endedAt: new Date(now - age),
        postMessageLimit: 10, patientPostMessageCount: count }));
      for (const role of ['PATIENT', 'DOCTOR']) {
        await expect(info(role)).resolves.toMatchObject({ chatEnabled: false, canViewChat: true, remainingPatientMessages: 0 });
        await expect(send(role)).rejects.toMatchObject({ statusCode: 403 });
      }
      const history = [{ content: 'previous message' }];
      Message.find.mockReturnValue({ sort: () => ({ limit: () => query(history) }) });
      await expect(messages.getMessageHistory({ conversationId: 'room', consultationId: 'c', requesterId: 'user' }))
        .resolves.toMatchObject({ messages: history, remainingPatientMessages: 0 });
    });
  test('one remaining message before expiry, atomic update rejects a racing send', async () => {
    model.findOne.mockReturnValue(query({ ...session, status: 'COMPLETED', endedAt: new Date(now - windowMs + 1),
      postMessageLimit: 5, patientPostMessageCount: 4 }));
    await expect(info('PATIENT')).resolves.toMatchObject({ chatEnabled: true, remainingPatientMessages: 1 });
    model.findOneAndUpdate.mockReturnValueOnce(query(null));
    await expect(send('PATIENT')).rejects.toMatchObject({ statusCode: 403 });
    expect(model.findOneAndUpdate.mock.calls[0][0].$or).toContainEqual({
      status: 'COMPLETED', endedAt: { $gt: new Date(now - windowMs) }, patientPostMessageCount: { $lt: 5 },
    });
  });
  test('fifth patient send makes the socket read-only', async () => {
    const completed = { ...session, status: 'COMPLETED', endedAt: new Date(now - 1),
      postMessageLimit: 5, patientPostMessageCount: 4 };
    model.findOne.mockReturnValue(query(completed));
    model.findOneAndUpdate.mockReturnValueOnce(query({ ...completed, patientPostMessageCount: 5 }));
    Message.create.mockResolvedValueOnce({ toObject: () => ({ content: 'hello' }) });
    await send('PATIENT');
    expect(emit).toHaveBeenCalledWith('session_updated', expect.objectContaining({
      chatEnabled: false, remainingPatientMessages: 0, endedAt: completed.endedAt,
    }));
  });
  test('a failed write returns the reserved message allowance', async () => {
    const completed = { ...session, status: 'COMPLETED', endedAt: new Date(now - 1),
      postMessageLimit: 5, patientPostMessageCount: 4 };
    model.findOne.mockReturnValue(query(completed));
    model.findOneAndUpdate.mockReturnValueOnce(query({ ...completed, patientPostMessageCount: 5 }));
    Message.create.mockRejectedValueOnce(new Error('write failed'));
    await expect(send('PATIENT')).rejects.toThrow('write failed');
    expect(model.updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: 's' }),
      { $inc: { patientPostMessageCount: -1 } });
  });
  test('completion timestamp and five-message cap survive delayed chat delivery', async () => {
    const end = new Date(now - 3600000);
    await expect(endChatSession('c', 'COMPLETED', 12, end.toISOString()))
      .resolves.toMatchObject({ endedAt: end, postMessageLimit: 5 });
  });
});
