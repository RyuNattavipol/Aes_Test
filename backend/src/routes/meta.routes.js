import { Router } from 'express';
import { asyncHandler } from '../http.js';
import { getMeta } from '../controllers/meta.controller.js';

const router = Router();

router.get('/meta', asyncHandler(getMeta));

export default router;
