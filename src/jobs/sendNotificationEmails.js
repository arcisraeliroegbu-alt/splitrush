// Emails in-app notifications (never containing login details). Each row is claimed with SKIP LOCKED.
const db = require('../config/database');
const notifications = require('../services/notificationService');
exports.run = () => notifications.sendPendingEmails(db);
