// Voice recordings (send-audio, send-audio-base64), as a reproducible overlay like
// update-member-docs.mjs: it adds the two operations right after send-text and leaves
// every other operation as it is.
// Source: packages/integrations/src/make/{controller,schema,service,audio}.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('../openapi-make.json', import.meta.url));
const spec = JSON.parse(readFileSync(file, 'utf8'));
const tags = ['Make.com Integration'];
const security = [{ organizationId: [] }];

const phoneProperties = {
  phoneNumber: { type: 'string', minLength: 1, description: 'Contact phone number. Use the full international number, for example 972501234567.', example: '972501234567' },
  phone: { type: 'string', minLength: 1, description: 'Alternative to phoneNumber. If both are supplied, phone takes precedence.' },
};
const senderProperties = {
  sentByUserId: { type: 'string', description: 'ID of the sending user, recorded on the message. Default: api.' },
  sentByUserName: { type: 'string', description: 'Name of the sending user, shown in the chat. Default: API.' },
  avoidBlacklist: { type: 'boolean', description: 'When true, a blacklisted number is skipped: HTTP 200 with skipped: true, and nothing is sent.' },
};

const AUDIO_RULES = [
  '**Audio rules**',
  '',
  '- Types WhatsApp accepts: MP3 (`audio/mpeg`), M4A (`audio/mp4`), AAC (`audio/aac`), AMR (`audio/amr`) and OGG with the Opus codec (`audio/ogg`). WAV, WebM and other types are refused.',
  '- Up to 16 MB.',
  '- OGG is converted to M4A before sending, as recordings made in the SmartSend chat are.',
  '- The recording is stored in SmartSend and plays in the contact\'s chat. `uploadedMediaUrl` in the response is its address.',
].join('\n');

const WINDOW = 'Like `send-text`, this works only inside the WhatsApp 24-hour customer service window: the contact must have messaged you in the last 24 hours. When the window is closed, you get HTTP 400 with the same message as `send-text`. Send an approved template instead.';

const windowClosed = "Cannot send free-form message: Customer's last message was at 2026-12-16T11:00:00.000Z, which is outside the 24-hour window. Use a template message instead.";
const commonErrors = {
  windowClosed: { summary: 'The 24-hour window is closed', value: { success: false, message: windowClosed } },
  noConversation: { summary: 'The contact never messaged you', value: { success: false, message: 'Cannot send free-form message: No previous messages from this customer. Use a template message to initiate conversation.' } },
  unsupportedType: { summary: 'A type WhatsApp does not accept', value: { success: false, message: 'Unsupported audio type: audio/wav. WhatsApp accepts AAC, AMR, MP3, M4A (audio/mp4) or OGG (Opus) audio.' } },
  tooLarge: { summary: 'Larger than 16 MB', value: { success: false, message: 'Audio is larger than the 16 MB WhatsApp allows' } },
  missingField: { summary: 'A required field is missing', value: { success: false, message: 'validation failed' } },
};
const urlErrors = {
  notHttps: { summary: 'audioUrl is not https', value: { success: false, message: 'audioUrl must be a public https URL' } },
  blockedAddress: { summary: 'audioUrl points to an internal address', value: { success: false, message: 'audioUrl was refused: blocked internal address. Use a public https URL.' } },
  httpError: { summary: 'audioUrl answers with an error', value: { success: false, message: 'audioUrl answered HTTP 404' } },
  timeout: { summary: 'audioUrl takes longer than 20 seconds', value: { success: false, message: 'audioUrl did not answer within 20 seconds' } },
};
const base64Errors = {
  invalidBase64: { summary: 'audioBase64 is not base64', value: { success: false, message: 'audioBase64 is not valid base64' } },
  empty: { summary: 'The recording is empty', value: { success: false, message: 'Audio is empty' } },
};

const errorSchema = { type: 'object', required: ['success', 'message'], properties: { success: { type: 'boolean', enum: [false] }, message: { type: 'string' } } };
const badRequest = (examples) => ({
  description: 'The recording was not sent. `message` says why: a closed 24-hour window, a missing field, or audio WhatsApp does not accept.',
  content: { 'application/json': { schema: errorSchema, examples } },
});

const STORED = 'https://cdn.example.com/media/voice.m4a';
const sent = (message) => ({
  description: 'The recording was sent, or skipped for a blacklisted number when avoidBlacklist is true.',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['success', 'message', 'data'],
        properties: {
          success: { type: 'boolean', enum: [true] },
          message: { type: 'string' },
          data: {
            type: 'object',
            properties: {
              conversation: { type: 'object', description: 'The contact\'s conversation record.' },
              message: { type: 'object', description: 'The sent message record: type is audio and mediaUrl is the stored recording.' },
              uploadedMediaUrl: { type: 'string', description: 'Address of the stored recording (the same as message.mediaUrl).' },
              skipped: { type: 'boolean', description: 'Only when a blacklisted number was skipped.' },
              reason: { type: 'string', description: 'Only when skipped: why.' },
            },
          },
        },
      },
      examples: {
        sent: {
          summary: 'Sent',
          value: {
            success: true,
            message,
            data: {
              conversation: { id: 'conversation_123', phoneNumber: '972501234567' },
              message: { id: 'message_123', type: 'audio', status: 'sent', mediaUrl: STORED },
              uploadedMediaUrl: STORED,
            },
          },
        },
        skipped: {
          summary: 'Skipped (blacklisted, avoidBlacklist: true)',
          value: { success: true, message: 'Phone number 972501234567 is blacklisted', data: { success: false, skipped: true, reason: 'Phone number 972501234567 is blacklisted' } },
        },
      },
    },
  },
});
const phoneRequired = [{ required: ['phoneNumber'] }, { required: ['phone'] }];

export const audioPaths = {
  '/integrations/make/messages/send-audio': {
    post: {
      operationId: 'sendAudioFromUrl',
      summary: 'Send a voice recording from a URL',
      tags,
      security,
      description: [
        'Send a voice recording to a contact as a WhatsApp audio message. SmartSend downloads the file from `audioUrl`, stores it and sends it.',
        '',
        WINDOW,
        '',
        AUDIO_RULES,
        '',
        '**URL rules**',
        '',
        '- `https` only, on the standard port (443), and publicly reachable. Internal and private addresses are refused.',
        '- Up to 3 redirects, each checked again. The download must finish within 20 seconds.',
        '- The type comes from the `Content-Type` header of the response. When it is generic (`application/octet-stream`), the file extension decides: `.mp3`, `.m4a`, `.aac`, `.amr`, `.ogg` or `.opus`.',
        '',
        'To send the file itself instead of a link, use `POST /integrations/make/messages/send-audio-base64`.',
      ].join('\n'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['audioUrl'],
              anyOf: phoneRequired,
              properties: {
                ...phoneProperties,
                audioUrl: { type: 'string', format: 'uri', description: 'Public https URL of the recording.', example: 'https://example.com/recordings/voice.mp3' },
                ...senderProperties,
              },
            },
            example: { phoneNumber: '972501234567', audioUrl: 'https://example.com/recordings/voice.mp3' },
          },
        },
      },
      responses: {
        '200': sent('Audio message sent successfully'),
        '400': badRequest({ ...commonErrors, ...urlErrors }),
      },
    },
  },
  '/integrations/make/messages/send-audio-base64': {
    post: {
      operationId: 'sendAudioBase64',
      summary: 'Send a voice recording as base64',
      tags,
      security,
      description: [
        'Send a voice recording to a contact as a WhatsApp audio message. The recording itself goes in the JSON body, base64-encoded, with its MIME type and file name.',
        '',
        WINDOW,
        '',
        AUDIO_RULES,
        '',
        '**Body**',
        '',
        '- `audioBase64` may also be a data URL, for example `data:audio/mpeg;base64,...`.',
        '- The JSON body may be up to 60 MB, which leaves room for a 16 MB recording in base64.',
        '- A long base64 string can be too long for a command line. Write the body to a file and send it with `curl --data @body.json`.',
        '',
        'To send a link instead of the file, use `POST /integrations/make/messages/send-audio`.',
      ].join('\n'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['audioBase64', 'mimeType', 'fileName'],
              anyOf: phoneRequired,
              properties: {
                ...phoneProperties,
                audioBase64: { type: 'string', description: 'The recording, base64-encoded. A data URL also works.' },
                mimeType: { type: 'string', description: 'The recording\'s type, for example audio/mpeg.', example: 'audio/mpeg' },
                fileName: { type: 'string', description: 'File name, for example voice.mp3.', example: 'voice.mp3' },
                ...senderProperties,
              },
            },
            example: { phoneNumber: '972501234567', audioBase64: 'SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4Ljc2LjEwMAAAAAAAAAAAAAAA...', mimeType: 'audio/mpeg', fileName: 'voice.mp3' },
          },
        },
      },
      responses: {
        '200': sent('Audio message sent successfully'),
        '400': badRequest({ ...commonErrors, ...base64Errors }),
      },
    },
  },
};

// Right after send-text, the other message that needs an open 24-hour window.
const AFTER = '/integrations/make/messages/send-text';
const paths = {};
for (const [path, item] of Object.entries(spec.paths)) {
  if (path in audioPaths) continue;
  paths[path] = item;
  if (path === AFTER) Object.assign(paths, audioPaths);
}
if (!(AFTER in spec.paths)) Object.assign(paths, audioPaths);

const generated = `${JSON.stringify({ ...spec, paths }, null, 2)}\n`;
if (process.argv.includes('--check')) {
  if (readFileSync(file, 'utf8') !== generated) {
    console.error('Audio API reference is stale. Run node scripts/update-audio-docs.mjs');
    process.exitCode = 1;
  }
} else {
  writeFileSync(file, generated);
  console.log('Updated the two voice-recording API operations.');
}
