const router = require('express').Router();
const publicController = require('../controllers/public.controller');

router.get('/', publicController.landing);
router.get('/subscriptions/:id', publicController.detail);

module.exports = router;

