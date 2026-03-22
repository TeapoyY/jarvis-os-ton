/**
 * JARVIS OS — Payment Module
 * TON криптоплатёжная система
 * 
 * Принцип (урок 14 ИИздец):
 * 1. Создаём invoice (адрес + сумма + memo с user_id)
 * 2. Клиент платит
 * 3. Мы мониторим TON адрес (вместо webhook)
 * 4. Находим транзакцию с нашим memo → активируем подписку
 */

require('./env-loader');
const { createClient } = require('@supabase/supabase-js');
const { tg } = require('./utils');

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Наш TON кошелёк для приёма платежей (задать в .env)
const TON_RECEIVER = process.env.TON_RECEIVER_ADDRESS || '';
const NOWPAYMENTS_KEY = process.env.NOWPAYMENTS_API_KEY || '';
const NOWPAYMENTS_IPN_SECRET = process.env.NOWPAYMENTS_IPN_SECRET || '';

// ── NowPayments — создать invoice ─────────────────────────────────────────
async function createNowPaymentsInvoice(userId, product, currency = 'ton') {
  const plan = PLANS[product];
  if (!plan) throw new Error('Неизвестный продукт: ' + product);

  // Получаем курс TON → USD
  const priceUsd = plan.price_ton * 3.5; // ~$3.5 за TON (приблизительно)

  const r = await fetch('https://api.nowpayments.io/v1/invoice', {
    method: 'POST',
    headers: {
      'x-api-key': NOWPAYMENTS_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      price_amount: priceUsd,
      price_currency: 'usd',
      pay_currency: currency,
      order_id: `jrv_${userId}_${product}_${Date.now()}`,
      order_description: plan.description,
      ipn_callback_url: 'https://209.38.237.240.nip.io/api/payment/nowpayments-webhook',
      success_url: 'https://t.me/Bro_eat_bot',
      cancel_url: 'https://t.me/Bro_eat_bot',
      is_fixed_rate: false,
      is_fee_paid_by_user: false,
      // Metadata для идентификации пользователя
      metadata: JSON.stringify({ userId: String(userId), product })
    })
  });
  const d = await r.json();
  if (!d.id) throw new Error(JSON.stringify(d));
  return {
    invoice_id: d.id,
    invoice_url: d.invoice_url,
    price_amount: d.price_amount,
    price_currency: d.price_currency,
    order_id: d.order_id
  };
}

// ── NowPayments — обработать webhook (IPN) ────────────────────────────────
async function handleNowPaymentsWebhook(body, signature) {
  // Верифицируем подпись если есть IPN secret
  if (NOWPAYMENTS_IPN_SECRET && signature) {
    const crypto = require('crypto');
    const sorted = JSON.stringify(Object.keys(body).sort().reduce((r,k)=>{r[k]=body[k];return r;},{}));
    const expected = crypto.createHmac('sha512', NOWPAYMENTS_IPN_SECRET).update(sorted).digest('hex');
    if (expected !== signature) {
      console.error('[payment] NowPayments: невалидная подпись!');
      return false;
    }
  }

  const { payment_status, order_id, actually_paid, pay_currency } = body;

  // Только финальные статусы
  if (!['finished', 'partially_paid'].includes(payment_status)) return true;

  // Парсим order_id: jrv_{userId}_{product}_{timestamp}
  const parts = (order_id || '').split('_');
  if (parts.length < 4 || parts[0] !== 'jrv') {
    console.error('[payment] NowPayments: неверный order_id:', order_id);
    return false;
  }
  const userId = parts[1];
  const product = parts.slice(2, -1).join('_');

  await activateSubscription(userId, product, order_id, actually_paid);
  console.log('[payment] NowPayments ✅ активирован:', userId, product, actually_paid, pay_currency);
  return true;
}

// Тарифы
const PLANS = {
  calorie_premium: {
    name: 'Calorie Tracker Premium',
    price_ton: 1.5,      // ~$3-5 в TON
    days: 30,
    description: '30 дней Premium доступа'
  },
  jarvis_basic: {
    name: 'JARVIS OS Basic',
    price_ton: 5.0,
    days: 30,
    description: '30 дней JARVIS Basic'
  }
};

// ── Создать invoice ────────────────────────────────────────────────────────
function createInvoice(userId, product) {
  const plan = PLANS[product];
  if (!plan) throw new Error(`Неизвестный продукт: ${product}`);
  
  // memo = уникальный идентификатор платежа (user_id + product + timestamp)
  const memo = `jrv_${userId}_${product}_${Date.now()}`;
  
  return {
    address: TON_RECEIVER,
    amount: plan.price_ton,
    memo,
    plan,
    product,
    userId,
    // Ссылка для оплаты через Telegram @wallet
    tg_link: `https://t.me/wallet?startattach=tonconnect&amount=${plan.price_ton}&comment=${memo}`,
    // Ссылка для любого TON кошелька
    ton_link: `ton://transfer/${TON_RECEIVER}?amount=${Math.round(plan.price_ton * 1e9)}&text=${memo}`
  };
}

// ── Проверить транзакцию TON ───────────────────────────────────────────────
async function checkTonTransaction(memo, expectedAmount) {
  if (!TON_RECEIVER) return null;
  try {
    // Используем публичный API toncenter
    const r = await fetch(
      `https://toncenter.com/api/v2/getTransactions?address=${TON_RECEIVER}&limit=20&api_key=${process.env.TONCENTER_API_KEY || ''}`,
      { signal: AbortSignal.timeout(10000) }
    );
    const d = await r.json();
    if (!d.ok || !d.result) return null;

    for (const tx of d.result) {
      const inMsg = tx.in_msg;
      if (!inMsg) continue;
      const comment = inMsg.message || '';
      const value = parseInt(inMsg.value || 0) / 1e9; // в TON
      
      if (comment === memo && value >= expectedAmount * 0.95) {
        return {
          hash: tx.transaction_id?.hash,
          amount: value,
          from: inMsg.source,
          timestamp: tx.utime
        };
      }
    }
    return null;
  } catch(e) {
    console.error('[payment] TON check err:', e.message);
    return null;
  }
}

// ── Активировать подписку ──────────────────────────────────────────────────
async function activateSubscription(userId, product, txHash, amount) {
  const plan = PLANS[product];
  if (!plan) return false;

  const expiresAt = new Date(Date.now() + plan.days * 24 * 3600 * 1000).toISOString();

  try {
    const { error } = await sb.from('subscriptions').upsert({
      user_id: String(userId),
      product,
      plan: 'premium',
      status: 'active',
      payment_hash: txHash,
      payment_amount: amount,
      payment_currency: 'TON',
      activated_at: new Date().toISOString(),
      expires_at: expiresAt,
      updated_at: new Date().toISOString()
    }, { onConflict: 'payment_hash' });

    if (error) throw error;

    await tg(
      `💎 *Новая оплата!*\n\n` +
      `Продукт: ${plan.name}\n` +
      `Пользователь: ${userId}\n` +
      `Сумма: ${amount} TON\n` +
      `Активно до: ${expiresAt.split('T')[0]}`
    ).catch(() => {});

    return true;
  } catch(e) {
    console.error('[payment] activate err:', e.message);
    return false;
  }
}

// ── Проверить активна ли подписка ─────────────────────────────────────────
async function hasActiveSubscription(userId, product) {
  try {
    const { data } = await sb.from('subscriptions')
      .select('status, expires_at')
      .eq('user_id', String(userId))
      .eq('product', product)
      .eq('status', 'active')
      .order('expires_at', { ascending: false })
      .limit(1);

    if (!data?.length) return false;
    const sub = data[0];
    if (!sub.expires_at) return true;
    return new Date(sub.expires_at) > new Date();
  } catch(e) {
    return false;
  }
}

// ── Мониторинг pending платежей (cron каждые 5 мин) ───────────────────────
async function monitorPendingPayments() {
  try {
    const { data: pending } = await sb.from('subscriptions')
      .select('*')
      .eq('status', 'pending')
      .gt('created_at', new Date(Date.now() - 2 * 3600 * 1000).toISOString()); // последние 2 часа

    if (!pending?.length) return;
    console.log(`[payment] Проверяем ${pending.length} pending платежей`);

    for (const p of pending) {
      const plan = PLANS[p.product];
      if (!plan || !p.payment_hash) continue;

      const tx = await checkTonTransaction(p.payment_hash, plan.price_ton);
      if (tx) {
        await activateSubscription(p.user_id, p.product, tx.hash, tx.amount);
        console.log(`[payment] ✅ Активирован: ${p.user_id} → ${p.product}`);
      }
    }
  } catch(e) {
    console.error('[payment] monitor err:', e.message);
  }
}

// ── Создать pending запись ─────────────────────────────────────────────────
async function createPendingPayment(userId, product, memo) {
  const { error } = await sb.from('subscriptions').insert({
    user_id: String(userId),
    product,
    plan: 'pending',
    status: 'pending',
    payment_hash: memo, // используем memo как временный ключ
    updated_at: new Date().toISOString()
  });
  if (error) console.error('[payment] pending insert err:', error.message);
}

module.exports = {
  createInvoice,
  createNowPaymentsInvoice,
  handleNowPaymentsWebhook,
  createPendingPayment,
  checkTonTransaction,
  activateSubscription,
  hasActiveSubscription,
  monitorPendingPayments,
  PLANS
};
