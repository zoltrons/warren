// Whose iframes take part of a card's fields on another site's checkout. A card fill the user started in the page writes
// into a frame of another origin only when it is one of these (or the one the user picked the card in): any other
// third-party frame, an ad for one, can hold a hidden cc-number box as well.
// A provider missing here costs a pick: opening the menu inside its frame fills every frame of that origin.
const PAYMENT_HOSTS = [
  "2checkout.com", "adyen.com", "authorize.net", "bluesnap.com", "braintreegateway.com", "chargebee.com", "checkout.com",
  "cybersource.com", "globalpay.com", "iyzipay.com", "klarna.com", "mercadopago.com", "mollie.com", "moneris.com",
  "paddle.com", "paypal.com", "paytr.com", "payu.com", "razorpay.com", "recurly.com", "safecharge.com", "shopifycs.com",
  "shopifyinc.com", "spreedly.com", "squarecdn.com", "squareup.com", "stripe.com", "worldpay.com",
];

export function isPaymentOrigin(origin: string): boolean {
  const u = URL.parse(origin);
  return u?.protocol === "https:" && PAYMENT_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}
