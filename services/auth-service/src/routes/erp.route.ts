import express, { RequestHandler } from 'express';
import {
  aiUsage,
  askErp,
  assistantHealth,
  connectErp,
  deleteErpUpload,
  disconnectErpSession,
  erpStatus,
  listAiChats,
  removeAiChat,
  saveAiChat,
  getErpUpload,
  listErpUploads,
  uploadToErp,
} from '../controllers/erp.controller.js';
import authMiddleware from '../middleware/Auth.middleware.js';

const router = express.Router();
const protect = authMiddleware as unknown as RequestHandler;

router.post('/connect', protect, connectErp as unknown as RequestHandler);
router.get('/status', protect, erpStatus as unknown as RequestHandler);
router.post('/disconnect', protect, disconnectErpSession as unknown as RequestHandler);
router.post('/ask/stream', protect, askErp as unknown as RequestHandler);
router.get('/usage', protect, aiUsage as unknown as RequestHandler);
router.get('/assistant-health', protect, assistantHealth as unknown as RequestHandler);
router.post('/uploads', protect, uploadToErp as unknown as RequestHandler);
router.get('/uploads', protect, listErpUploads as unknown as RequestHandler);
router.get('/uploads/:id', protect, getErpUpload as unknown as RequestHandler);
router.delete('/uploads/:id', protect, deleteErpUpload as unknown as RequestHandler);
router.get('/conversations', protect, listAiChats as unknown as RequestHandler);
router.put('/conversations/:id', protect, saveAiChat as unknown as RequestHandler);
router.delete('/conversations/:id', protect, removeAiChat as unknown as RequestHandler);

export default router;
