import { prisma } from '../lib/prisma.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/appError.js';
import type { CreateReviewInput, UpdateReviewInput, ListProductReviewsQuery } from '../validations/review.validation.js';

const reviewSelect = {
  id: true,
  userId: true,
  rating: true,
  title: true,
  comment: true,
  images: true,
  isVerifiedPurchase: true,
  createdAt: true,
  user: { select: { firstName: true, lastName: true } }
} as const;

async function getBooleanSetting(key: string, fallback: boolean): Promise<boolean> {
  const setting = await prisma.storeSetting.findUnique({ where: { key }, select: { value: true } });
  if (!setting) return fallback;
  return setting.value === 'true';
}

async function findActiveProductBySlug(slug: string) {
  const product = await prisma.product.findUnique({
    where: { slug },
    select: { id: true, isActive: true, isArchived: true }
  });
  if (!product || !product.isActive || product.isArchived) {
    throw new NotFoundError('Product not found');
  }
  return product;
}

export class ReviewService {
  /** Public: rating summary (average, per-star breakdown) + paginated approved reviews. */
  static async listProductReviews(slug: string, query: ListProductReviewsQuery) {
    const product = await findActiveProductBySlug(slug);
    const where = { productId: product.id, isApproved: true };
    const skip = (query.page - 1) * query.limit;

    const [total, reviews, aggregate, grouped] = await Promise.all([
      prisma.review.count({ where }),
      prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.limit,
        select: reviewSelect
      }),
      prisma.review.aggregate({ where, _avg: { rating: true } }),
      prisma.review.groupBy({ by: ['rating'], where, _count: { _all: true } })
    ]);

    const breakdown: Record<'1' | '2' | '3' | '4' | '5', number> = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
    for (const row of grouped) {
      const key = String(row.rating) as keyof typeof breakdown;
      if (key in breakdown) breakdown[key] = row._count._all;
    }
    const recommended = breakdown['4'] + breakdown['5'];

    const totalPages = Math.ceil(total / query.limit);
    return {
      summary: {
        averageRating: aggregate._avg.rating ? Number(aggregate._avg.rating.toFixed(1)) : 0,
        totalReviews: total,
        recommendedPercent: total > 0 ? Number(((recommended / total) * 100).toFixed(2)) : 0,
        breakdown
      },
      reviews: reviews.map((r) => ({
        ...r,
        authorName: [r.user.firstName, r.user.lastName].filter(Boolean).join(' ') || 'Customer'
      })),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNextPage: query.page < totalPages,
        hasPrevPage: query.page > 1
      }
    };
  }

  /** Authenticated customer: create one review per product (with up to 3 image URLs). */
  static async createReview(slug: string, userId: string, input: CreateReviewInput) {
    const reviewsEnabled = await getBooleanSetting('feature.reviews_enabled', true);
    if (!reviewsEnabled) {
      throw new ForbiddenError('Reviews are currently disabled for this store');
    }

    const product = await findActiveProductBySlug(slug);

    const existing = await prisma.review.findUnique({
      where: { productId_userId: { productId: product.id, userId } },
      select: { id: true }
    });
    if (existing) {
      throw new ConflictError('You have already reviewed this product');
    }

    const deliveredPurchase = await prisma.orderItem.findFirst({
      where: { productId: product.id, order: { userId, status: 'DELIVERED' } },
      select: { id: true }
    });

    const moderationRequired = await getBooleanSetting('feature.review_moderation', false);

    const review = await prisma.review.create({
      data: {
        productId: product.id,
        userId,
        rating: input.rating,
        title: input.title,
        comment: input.comment,
        images: input.images,
        isVerifiedPurchase: Boolean(deliveredPurchase),
        isApproved: !moderationRequired
      },
      select: { ...reviewSelect, isApproved: true }
    });

    return review;
  }

  /** Update an existing review by author or admin */
  static async updateReview(reviewId: string, userId: string, input: UpdateReviewInput, userRole?: string) {
    const existing = await prisma.review.findUnique({
      where: { id: reviewId },
      select: { id: true, userId: true, productId: true }
    });

    if (!existing) {
      throw new NotFoundError('Review not found');
    }

    if (existing.userId !== userId && userRole !== 'ADMIN') {
      throw new ForbiddenError('You can only modify your own review');
    }

    const updated = await prisma.review.update({
      where: { id: reviewId },
      data: {
        ...(input.rating !== undefined ? { rating: input.rating } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
        ...(input.images !== undefined ? { images: input.images } : {})
      },
      select: { ...reviewSelect, isApproved: true }
    });

    return updated;
  }

  /** Delete a review by author or admin */
  static async deleteReview(reviewId: string, userId: string, userRole?: string) {
    const existing = await prisma.review.findUnique({
      where: { id: reviewId },
      select: { id: true, userId: true }
    });

    if (!existing) {
      throw new NotFoundError('Review not found');
    }

    if (existing.userId !== userId && userRole !== 'ADMIN') {
      throw new ForbiddenError('You can only delete your own review');
    }

    await prisma.review.delete({
      where: { id: reviewId }
    });

    return { success: true, message: 'Review deleted successfully' };
  }
}
