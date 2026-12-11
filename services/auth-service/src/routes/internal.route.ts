import { Router } from "express";
import { askRoom, checkEmailRegistered, sendBridgeInviteEmail } from "../controllers/internal.controller.js";

const router = Router();

router.post("/check-email-registered", checkEmailRegistered);
router.post("/ai/room-ask", askRoom);
router.post("/send-bridge-invite", sendBridgeInviteEmail);

export default router;
