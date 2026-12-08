import { Router } from 'express';
import { asyncHandler } from '../http.js';
import { getDailyEnergy } from '../controllers/daily-energy.controller.js';

const router = Router();

router.get('/devices/:id/daily-energy', asyncHandler(getDailyEnergy));

export default router;
