import { Router } from 'express';
import { asyncHandler } from '../http.js';
import { listDevices } from '../controllers/devices.controller.js';

const router = Router();

router.get('/devices', asyncHandler(listDevices));

export default router;
