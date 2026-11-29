import { Router } from 'express';
import { authenticate } from '../middlewares/auth.js';
import { requireRole } from '../middlewares/role.js';
import { validate } from '../middlewares/validate.js';
import { createReviewSchema, productSlugParamSchema, updateReviewSchema } from '../validations/review.validation.js';
import { createReview, deleteReview, listProductReviews, updateReview } from '../controllers/review.controller.js';

// Mounted at /api/v1/products/:slug/reviews
export const reviewRouter = Router({ mergeParams: true });

reviewRouter.get('/', validate(productSlugParamSchema, 'params'), listProductReviews);

reviewRouter.post(
  '/',
  authenticate,
  requireRole(['CUSTOMER', 'ADMIN']),
  validate(productSlugParamSchema, 'params'),
  validate(createReviewSchema, 'body'),
  createReview
);

reviewRouter.put(
  '/:id',
  authenticate,
  requireRole(['CUSTOMER', 'ADMIN']),
  validate(updateReviewSchema, 'body'),
  updateReview
);

reviewRouter.delete(
  '/:id',
  authenticate,
  requireRole(['CUSTOMER', 'ADMIN']),
  deleteReview
);
