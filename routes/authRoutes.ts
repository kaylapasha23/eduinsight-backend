import { Router } from 'express';
import authController from '../controllers/authController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { validateBody } from '../middleware/validateMiddleware.js';
import { LoginSchema } from '../dtos/auth.dto.js';

const router = Router();

router.post('/login', validateBody(LoginSchema), authController.login);
router.post('/logout', authMiddleware, authController.logout);
router.post('/reset-password', authController.resetPassword);
router.get('/profile', authMiddleware, authController.getProfile);

export default router;
