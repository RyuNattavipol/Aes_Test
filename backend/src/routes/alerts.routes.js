import { Router } from 'express';
import { asyncHandler } from '../http.js';
import { listAlerts } from '../controllers/alerts.controller.js';

const router = Router();

router.get('/alerts', asyncHandler(listAlerts));

export default router;
