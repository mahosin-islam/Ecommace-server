import { z } from 'zod';

export const MAX_REVIEW_IMAGES = 3;

export const productSlugParamSchema = z.object({
  slug: z.string().trim().min(1)
});

export const listProductReviewsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(10)
});

export const createReviewSchema = z.object({
  rating: z.number().int().min(1, 'Rating must be between 1 and 5').max(5, 'Rating must be between 1 and 5'),
  title: z.string().trim().max(120).optional(),
  comment: z.string().trim().min(3, 'Review must be at least 3 characters').max(2000),
  images: z
    .array(z.string().url('Each image must be a valid URL'))
    .max(MAX_REVIEW_IMAGES, `You can upload up to ${MAX_REVIEW_IMAGES} images`)
    .default([])
});

export type ListProductReviewsQuery = z.infer<typeof listProductReviewsQuerySchema>;
export type CreateReviewInput = z.infer<typeof createReviewSchema>;
export const updateReviewSchema = createReviewSchema.partial();
export type UpdateReviewInput = z.infer<typeof updateReviewSchema>;
