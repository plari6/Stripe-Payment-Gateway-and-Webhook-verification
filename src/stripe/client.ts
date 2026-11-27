import Stripe from 'stripe';

/**
 * The slice of the Stripe SDK this app uses. The real SDK client satisfies it structurally,
 * and tests / the offline demo pass a FakeStripe that implements the same methods.
 */
export interface StripeApi {
  customers: {
    create(params: Stripe.CustomerCreateParams, options?: Stripe.RequestOptions): Promise<Stripe.Customer>;
  };
  checkout: {
    sessions: {
      create(params: Stripe.Checkout.SessionCreateParams, options?: Stripe.RequestOptions): Promise<Stripe.Checkout.Session>;
    };
  };
  billingPortal: {
    sessions: {
      create(params: Stripe.BillingPortal.SessionCreateParams, options?: Stripe.RequestOptions): Promise<Stripe.BillingPortal.Session>;
    };
  };
  subscriptions: {
    retrieve(id: string, params?: Stripe.SubscriptionRetrieveParams, options?: Stripe.RequestOptions): Promise<Stripe.Subscription>;
    list(params?: Stripe.SubscriptionListParams, options?: Stripe.RequestOptions): AsyncIterable<Stripe.Subscription>;
  };
  invoices: {
    pay(id: string, params?: Stripe.InvoicePayParams, options?: Stripe.RequestOptions): Promise<Stripe.Invoice>;
  };
  prices: {
    list(params?: Stripe.PriceListParams, options?: Stripe.RequestOptions): Promise<Stripe.ApiList<Stripe.Price>>;
    create(params: Stripe.PriceCreateParams, options?: Stripe.RequestOptions): Promise<Stripe.Price>;
  };
  products: {
    create(params: Stripe.ProductCreateParams, options?: Stripe.RequestOptions): Promise<Stripe.Product>;
    list(params?: Stripe.ProductListParams, options?: Stripe.RequestOptions): Promise<Stripe.ApiList<Stripe.Product>>;
  };
  events: {
    retrieve(id: string, params?: Stripe.EventRetrieveParams, options?: Stripe.RequestOptions): Promise<Stripe.Event>;
  };
  balance: {
    retrieve(params?: Stripe.BalanceRetrieveParams, options?: Stripe.RequestOptions): Promise<Stripe.Balance>;
  };
}

export function createStripeClient(secretKey: string): StripeApi {
  if (!/^(sk|rk)_(test|live)_/.test(secretKey)) {
    throw new Error('STRIPE_SECRET_KEY must start with sk_test_, sk_live_, rk_test_ or rk_live_');
  }
  const client = new Stripe(secretKey, {
    maxNetworkRetries: 2, // SDK retries with idempotency keys on network errors / 409 / 5xx
    timeout: 20_000,
    appInfo: { name: 'stripe-saas-billing', version: '1.0.0' },
  });
  return client;
}

export { Stripe };
