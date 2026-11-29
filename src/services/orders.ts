import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { Prisma, OrderStatus, StockMovementType } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { AppError, NotFoundError, BadRequestError } from '../utils/appError.js';
import { sendSuccess } from '../utils/response.js';
import { authenticate } from '../middlewares/auth.js';
import { evaluateCoupon } from './coupons.js';
import { restoreInventory, releaseCouponUsage } from './admin/adminOrders.js';

export interface CreateOrderItemInput {
  productId: string;
  variantId?: string;
  quantity: number;
}

export interface CreateOrderInput {
  userId?: string;
  customerEmail: string;
  customerPhone?: string;
  customerName: string;
  shippingAddress: Record<string, unknown>;
  billingAddress?: Record<string, unknown>;
  shippingMethod?: string;
  customerNotes?: string;
  couponCode?: string;
  paymentMethod: string;
  items: CreateOrderItemInput[];
}

function normalizePaymentMethod(method: string): string {
  const value = method.trim().toLowerCase();
  if (['cod', 'cash_on_delivery', 'cash-on-delivery'].includes(value)) return 'cod';
  if (['stripe', 'card', 'credit_card', 'credit-card', 'mock_card'].includes(value)) {
    return 'stripe';
  }
  if (value === 'bkash' || value === 'nagad') return value;
  throw new BadRequestError(`Unsupported payment method: ${method}`);
}

export class OrderService {
  static async checkout(input: CreateOrderInput) {
    if (!input.items || input.items.length === 0) {
      throw new BadRequestError('Order must contain at least one item');
    }

    const customerEmail = (input.customerEmail || '').trim().toLowerCase();
    if (!customerEmail) {
      throw new BadRequestError('Customer email is required to place an order.');
    }

    const paymentProvider = normalizePaymentMethod(input.paymentMethod);

    try {
      const order = await prisma.$transaction(
        async (tx) => {
          let subtotal = new Prisma.Decimal(0);
          const preparedOrderItems: Array<{
            productId: string;
            variantId: string | null;
            productTitle: string;
            variantTitle: string | null;
            sku: string;
            unitPrice: Prisma.Decimal;
            quantity: number;
            subtotal: Prisma.Decimal;
            total: Prisma.Decimal;
          }> = [];

          for (const item of input.items) {
            const product = await tx.product.findUnique({
              where: { id: item.productId }
            });

            if (!product || !product.isActive || product.isArchived) {
              throw new BadRequestError(`Product ${item.productId} is not available for purchase.`);
            }

            if (item.variantId) {
              const variant = await tx.productVariant.findUnique({
                where: { id: item.variantId }
              });

              if (!variant || !variant.isActive || variant.productId !== product.id) {
                throw new BadRequestError(`Variant ${item.variantId} is not valid.`);
              }

              if (variant.stock < item.quantity) {
                throw new BadRequestError(
                  `Insufficient stock for "${product.title} (${variant.title})". Requested: ${item.quantity}, Available: ${variant.stock}`
                );
              }

              const updatedVariant = await tx.productVariant.update({
                where: { id: variant.id },
                data: { stock: { decrement: item.quantity } }
              });

              await tx.inventoryLog.create({
                data: {
                  productId: product.id,
                  variantId: variant.id,
                  type: StockMovementType.SALE_ORDER,
                  quantityChange: -item.quantity,
                  previousStock: variant.stock,
                  newStock: updatedVariant.stock,
                  note: `Sold via customer checkout`
                }
              });

              const lineTotal = variant.price.mul(item.quantity);
              subtotal = subtotal.add(lineTotal);

              preparedOrderItems.push({
                productId: product.id,
                variantId: variant.id,
                productTitle: product.title,
                variantTitle: variant.title,
                sku: variant.sku,
                unitPrice: variant.price,
                quantity: item.quantity,
                subtotal: lineTotal,
                total: lineTotal
              });
            } else {
              if (product.stock < item.quantity) {
                throw new BadRequestError(
                  `Insufficient stock for "${product.title}". Requested: ${item.quantity}, Available: ${product.stock}`
                );
              }

              const updatedProduct = await tx.product.update({
                where: { id: product.id },
                data: { stock: { decrement: item.quantity } }
              });

              await tx.inventoryLog.create({
                data: {
                  productId: product.id,
                  type: StockMovementType.SALE_ORDER,
                  quantityChange: -item.quantity,
                  previousStock: product.stock,
                  newStock: updatedProduct.stock,
                  note: `Sold via customer checkout`
                }
              });

              const lineTotal = product.basePrice.mul(item.quantity);
              subtotal = subtotal.add(lineTotal);

              preparedOrderItems.push({
                productId: product.id,
                variantId: null,
                productTitle: product.title,
                variantTitle: null,
                sku: product.sku,
                unitPrice: product.basePrice,
                quantity: item.quantity,
                subtotal: lineTotal,
                total: lineTotal
              });
            }
          }

          // Single batch lookup for settings
          const settings = await tx.storeSetting.findMany({
            where: {
              key: {
                in: [
                  'tax.rate_percent',
                  'shipping.free_threshold',
                  'shipping.flat_rate',
                  'store.currency'
                ]
              }
            }
          });
          const settingsMap = new Map(settings.map((s) => [s.key, s.value]));

          const taxRate = parseFloat(settingsMap.get('tax.rate_percent') || '0') / 100;
          const freeShipThreshold = parseFloat(settingsMap.get('shipping.free_threshold') || '100');
          const flatRate = parseFloat(settingsMap.get('shipping.flat_rate') || '5');
          const currency = settingsMap.get('store.currency') || 'BDT';

          let discountAmount = new Prisma.Decimal(0);
          let couponId: string | null = null;

          if (input.couponCode) {
            const evaluation = await evaluateCoupon(
              tx,
              input.couponCode,
              subtotal.toNumber(),
              input.userId ?? null
            );
            discountAmount = new Prisma.Decimal(evaluation.discountAmount);
            couponId = evaluation.couponId;

            const now = new Date();
            const reserved = await tx.$executeRaw`
              UPDATE coupons
              SET "usageCount" = "usageCount" + 1
              WHERE id = ${evaluation.couponId}
                AND "isActive" = true
                AND "startDate" <= ${now}
                AND "endDate" >= ${now}
                AND ("usageLimit" IS NULL OR "usageCount" < "usageLimit")
            `;
            if (reserved === 0) {
              throw new BadRequestError('Coupon usage limit has been reached');
            }
          }

          const discountedSubtotal = subtotal.sub(discountAmount);
          const taxAmount = discountedSubtotal.mul(taxRate).toDecimalPlaces(2);
          const shippingAmount =
            discountedSubtotal.toNumber() >= freeShipThreshold
              ? new Prisma.Decimal(0)
              : new Prisma.Decimal(flatRate);

          const totalAmount = discountedSubtotal.add(taxAmount).add(shippingAmount);

          const datePrefix = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const randomSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
          const orderNumber = `ORD-${datePrefix}-${randomSuffix}`;

          const newOrder = await tx.order.create({
            data: {
              orderNumber,
              userId: input.userId ?? null,
              customerEmail,
              customerPhone: input.customerPhone,
              customerName: input.customerName,
              status: OrderStatus.PENDING,
              subtotal,
              discountAmount,
              taxAmount,
              shippingAmount,
              totalAmount,
              currency,
              shippingAddress: input.shippingAddress as any,
              billingAddress: (input.billingAddress as any) ?? (input.shippingAddress as any),
              shippingMethod: input.shippingMethod ?? 'Standard Delivery',
              customerNotes: input.customerNotes,
              items: {
                create: preparedOrderItems
              },
              statusHistory: {
                create: {
                  toStatus: OrderStatus.PENDING,
                  note: 'Order placed by customer',
                  changedByUserId: input.userId ?? null
                }
              },
              ...(couponId
                ? {
                  couponUsages: {
                    create: {
                      couponId,
                      userId: input.userId ?? null,
                      discountApplied: discountAmount
                    }
                  }
                }
                : {}),
              payments: {
                create: {
                  provider: paymentProvider,
                  amount: totalAmount,
                  currency,
                  status: 'PENDING',
                  paymentMethod: paymentProvider
                }
              }
            },
            include: {
              items: true,
              payments: true,
              couponUsages: true
            }
          });

          if (input.userId) {
            const cart = await tx.cart.findUnique({ where: { userId: input.userId } });
            if (cart) {
              await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
            }
          }

          return newOrder;
        },
        {
          maxWait: 15000,
          timeout: 30000
        }
      );

      return order;
    } catch (err: any) {
      if (err instanceof AppError) throw err;
      console.error('[CHECKOUT TRANSACTION FAILED]:', err);
      throw new BadRequestError(
        err?.message || 'Order placement failed. Please verify your items and try again.'
      );
    }
  }

  static async getCustomerOrders(userId: string, page: number = 1, limit: number = 10) {
    const skip = (page - 1) * limit;

    const [total, orders] = await prisma.$transaction([
      prisma.order.count({ where: { userId } }),
      prisma.order.findMany({
        where: { userId },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          items: true,
          payments: {
            select: { id: true, provider: true, status: true, amount: true }
          }
        }
      })
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      orders,
      meta: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    };
  }

  static async getOrderById(orderId: string, userId?: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        payments: true,
        statusHistory: {
          orderBy: { createdAt: 'asc' }
        }
      }
    });

    if (!order) {
      throw new NotFoundError('Order not found');
    }

    if (userId && order.userId !== userId) {
      throw new NotFoundError('Order not found');
    }

    return order;
  }

  static async cancelOrder(orderId: string, userId: string, reason?: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { payments: true }
    });

    if (!order || order.userId !== userId) {
      throw new NotFoundError('Order not found');
    }

    if (order.status === 'CANCELLED') {
      return await this.getOrderById(orderId, userId);
    }

    if (!['PENDING', 'CONFIRMED'].includes(order.status)) {
      throw new BadRequestError(
        `Order status is ${order.status}. Orders in transit or delivered cannot be cancelled. If delivered, you can request a return.`
      );
    }

    const cancellationReason = reason?.trim() || 'Cancelled by customer';

    await prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: orderId },
        data: {
          status: 'CANCELLED',
          customerNotes: order.customerNotes
            ? `${order.customerNotes}\n[Cancellation Reason]: ${cancellationReason}`
            : `[Cancellation Reason]: ${cancellationReason}`
        }
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          fromStatus: order.status,
          toStatus: 'CANCELLED',
          note: cancellationReason,
          changedByUserId: userId
        }
      });

      await tx.payment.updateMany({
        where: {
          orderId,
          status: { in: ['PENDING', 'AUTHORIZED'] }
        },
        data: { status: 'FAILED', errorMessage: 'Order cancelled by customer' }
      });

      await restoreInventory(tx, orderId, order.orderNumber, userId, 'Customer cancelled');
      await releaseCouponUsage(tx, orderId);
    });

    return await this.getOrderById(orderId, userId);
  }

  static async requestReturn(orderId: string, userId: string, reason: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId }
    });

    if (!order || order.userId !== userId) {
      throw new NotFoundError('Order not found');
    }

    if (order.status === 'RETURNED') {
      return await this.getOrderById(orderId, userId);
    }

    if (order.status !== 'DELIVERED') {
      throw new BadRequestError('Only delivered orders can be returned.');
    }

    const returnReason = reason?.trim() || 'Return requested by customer';

    await prisma.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: orderId },
        data: {
          status: 'RETURNED',
          customerNotes: order.customerNotes
            ? `${order.customerNotes}\n[Return Reason]: ${returnReason}`
            : `[Return Reason]: ${returnReason}`
        }
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId,
          fromStatus: 'DELIVERED',
          toStatus: 'RETURNED',
          note: returnReason,
          changedByUserId: userId
        }
      });
    });

    return await this.getOrderById(orderId, userId);
  }
}

export const orderRouter = Router();

orderRouter.post('/checkout', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await OrderService.checkout({
      ...req.body,
      userId: req.user?.id
    });
    sendSuccess(res, 201, order);
  } catch (err) {
    next(err);
  }
});

orderRouter.get('/', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 10;
    const { orders, meta } = await OrderService.getCustomerOrders(req.user!.id, page, limit);
    sendSuccess(res, 200, orders, meta);
  } catch (err) {
    next(err);
  }
});

orderRouter.get('/:id', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = req.params.id as string;
    const order = await OrderService.getOrderById(orderId, req.user?.id);
    sendSuccess(res, 200, order);
  } catch (err) {
    next(err);
  }
});

orderRouter.post('/:id/cancel', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = req.params.id as string;
    const { reason } = req.body || {};
    const updated = await OrderService.cancelOrder(orderId, req.user!.id, reason);
    sendSuccess(res, 200, updated);
  } catch (err) {
    next(err);
  }
});

orderRouter.post('/:id/return', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId = req.params.id as string;
    const { reason } = req.body || {};
    if (!reason || !reason.trim()) {
      throw new BadRequestError('Return reason is required.');
    }
    const updated = await OrderService.requestReturn(orderId, req.user!.id, reason);
    sendSuccess(res, 200, updated);
  } catch (err) {
    next(err);
  }
});