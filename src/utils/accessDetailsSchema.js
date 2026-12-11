// Access details for Password (login) and Invite link listings, as typed by a sharer (share wizard,
// My listings) or an admin (Official Store). Encrypted by the server; the listing's method decides
// which fields are kept (credentialService.accessValueFor).
const { z } = require('zod');

const accessDetailsSchema = z.object({
  username: z.string().max(500).optional(),
  password: z.string().max(2000).optional(),
  inviteLink: z.string().trim().url().max(2000).refine((v) => v.toLowerCase().startsWith('https://'), { message: 'Invite links must start with https://' }).optional(),
  instructions: z.string().max(2000).optional(),
}).strict();

module.exports = { accessDetailsSchema };
