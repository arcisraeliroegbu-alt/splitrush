// The signed-in user's own notifications (dashboard bell). Every query filters by req.user.id.
const router = require('express').Router();
const { z } = require('zod');
const db = require('../config/database');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const { asyncHandler } = require('../utils/errors');
const notifications = require('../services/notificationService');

router.use(authenticate);
router.get('/', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await notifications.listForUser(db, req.user.id));
}));
router.post('/read', validate(z.object({ ids: z.array(z.string().uuid()).max(100).optional() })),
  asyncHandler(async (req, res) => res.json(await notifications.markRead(db, req.user.id, req.body.ids))));
module.exports = router;
