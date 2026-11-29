import { Request, Response, NextFunction } from 'express';
import { ReviewService } from '../services/reviews.js';
import { sendSuccess } from '../utils/response.js';
import { UnauthorizedError } from '../utils/appError.js';
import { listProductReviewsQuerySchema, updateReviewSchema, type CreateReviewInput } from '../validations/review.validation.js';

export async function listProductReviews(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const query = listProductReviewsQuerySchema.parse(req.query);
    const { summary, reviews, meta } = await ReviewService.listProductReviews(req.params.slug as string, query);
    sendSuccess(res, 200, { summary, reviews }, meta);
  } catch (err) {
    next(err);
  }
}

export async function createReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) throw new UnauthorizedError();
    const review = await ReviewService.createReview(
      req.params.slug as string,
      req.user.id,
      req.body as CreateReviewInput
    );
    sendSuccess(res, 201, review);
  } catch (err) {
    next(err);
  }
}

export async function updateReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) throw new UnauthorizedError();
    const reviewId = req.params.id as string;
    const body = updateReviewSchema.parse(req.body);
    const review = await ReviewService.updateReview(
      reviewId,
      req.user.id,
      body,
      req.user.role
    );
    sendSuccess(res, 200, review);
  } catch (err) {
    next(err);
  }
}

export async function deleteReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) throw new UnauthorizedError();
    const reviewId = req.params.id as string;
    const result = await ReviewService.deleteReview(
      reviewId,
      req.user.id,
      req.user.role
    );
    sendSuccess(res, 200, result);
  } catch (err) {
    next(err);
  }
}
