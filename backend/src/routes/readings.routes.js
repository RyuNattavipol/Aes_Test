import { Router } from 'express';
import { asyncHandler } from '../http.js';
import { listReadings } from '../controllers/readings.controller.js';

const router = Router();

router.get('/readings', asyncHandler(listReadings));

export default router;
