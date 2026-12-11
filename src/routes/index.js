const express = require('express');
const router = express.Router();

const authController = require('../controllers/authController');
const tasksController = require('../controllers/tasksController');
const authenticate = require('../middleware/auth');
const validateId = require('../middleware/validateId');
const loginLimiter = require('../middleware/loginLimiter');

const limiter = loginLimiter();
router.post('/auth/register', limiter, authController.register);
router.post('/auth/login', limiter, authController.login);

router.get('/auth/me', authenticate, authController.me);

router.get('/tasks', authenticate, tasksController.list);
// has to come before /:id, otherwise "summary" becomes an id
router.get('/tasks/summary', authenticate, tasksController.summary);
router.get('/tasks/export', authenticate, tasksController.exportCsv);
router.delete('/tasks/completed', authenticate, tasksController.clearCompleted);
router.post('/tasks/complete', authenticate, tasksController.completeMany);
router.get('/tasks/:id', authenticate, validateId, tasksController.getById);
router.post('/tasks', authenticate, tasksController.create);
router.put('/tasks/:id', authenticate, validateId, tasksController.update);
// PUT here already changes only the fields sent, which is what most clients expect from PATCH
router.patch('/tasks/:id', authenticate, validateId, tasksController.update);
router.post('/tasks/:id/toggle', authenticate, validateId, tasksController.toggle);
router.post('/tasks/:id/duplicate', authenticate, validateId, tasksController.duplicate);
router.delete('/tasks/:id', authenticate, validateId, tasksController.remove);

module.exports = router;
