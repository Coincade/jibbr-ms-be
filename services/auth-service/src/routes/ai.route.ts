import express, { RequestHandler } from 'express';
import {
  aiUsage,
  askAi,
  assistantHealth,
  clearAiFeedback,
  countAiFeedbackPrompt,
  deleteAiUpload,
  finishAiFeedbackPrompt,
  getAiUpload,
  listAiChats,
  listAiProjects,
  listAiUploads,
  readAiFeedbackPrompt,
  removeAiChat,
  removeAiProject,
  saveAiChat,
  saveAiFeedback,
  saveAiProject,
  uploadToAi,
} from '../controllers/ai.controller.js';
import authMiddleware from '../middleware/Auth.middleware.js';

const router = express.Router();
const protect = authMiddleware as unknown as RequestHandler;

router.post('/ask/stream', protect, askAi as unknown as RequestHandler);
router.get('/usage', protect, aiUsage as unknown as RequestHandler);
router.get('/assistant-health', protect, assistantHealth as unknown as RequestHandler);
router.post('/feedback', protect, saveAiFeedback as unknown as RequestHandler);
router.delete('/feedback/:messageId', protect, clearAiFeedback as unknown as RequestHandler);
router.get('/feedback-prompt', protect, readAiFeedbackPrompt as unknown as RequestHandler);
router.post('/feedback-prompt/count', protect, countAiFeedbackPrompt as unknown as RequestHandler);
router.post('/feedback-prompt/done', protect, finishAiFeedbackPrompt as unknown as RequestHandler);
router.post('/uploads', protect, uploadToAi as unknown as RequestHandler);
router.get('/uploads', protect, listAiUploads as unknown as RequestHandler);
router.get('/uploads/:id', protect, getAiUpload as unknown as RequestHandler);
router.delete('/uploads/:id', protect, deleteAiUpload as unknown as RequestHandler);
router.get('/projects', protect, listAiProjects as unknown as RequestHandler);
router.put('/projects/:id', protect, saveAiProject as unknown as RequestHandler);
router.delete('/projects/:id', protect, removeAiProject as unknown as RequestHandler);
router.get('/conversations', protect, listAiChats as unknown as RequestHandler);
router.put('/conversations/:id', protect, saveAiChat as unknown as RequestHandler);
router.delete('/conversations/:id', protect, removeAiChat as unknown as RequestHandler);

export default router;
