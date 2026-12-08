import { Router } from 'express';
import healthRoutes from './health.routes.js';
import devicesRoutes from './devices.routes.js';
import dailyEnergyRoutes from './daily-energy.routes.js';
import readingsRoutes from './readings.routes.js';
import alertsRoutes from './alerts.routes.js';
import metaRoutes from './meta.routes.js';

const router = Router();

router.use(healthRoutes);
router.use(devicesRoutes);
router.use(dailyEnergyRoutes);
router.use(readingsRoutes);
router.use(alertsRoutes);
router.use(metaRoutes);

export default router;
