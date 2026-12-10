// DEMO_2026_PONDY/backend/routes/yeahpay.js

const express = require('express');
const router = express.Router();
const YeahPayService = require('../services/yeahpay.service');  // ✅ Class
const { poolPromise, sql } = require('../config/db');
const {
    getTenantDb,
    recordYeahPayCharge,
    lookupYeahPayCharge,
} = require('../utils/yeahpayChargeStore');

const FIXED_APP_ID = process.env.APP_ID || 'bin38m42efz4ta6f';

// Helper to resolve deviceSn & salt from DB if not passed
async function resolveTerminalConfig(modeOrIsCard) {
    try {
        const pool = await poolPromise;
        let targetDesc = '%PAYNOW%';
        if (typeof modeOrIsCard === 'string') {
            targetDesc = modeOrIsCard;
        } else if (modeOrIsCard === true) {
            targetDesc = '%CARD%';
        }
        const result = await pool.request()
            .input('pattern', sql.VarChar(50), targetDesc)
            .query(`
                SELECT TOP 1 DeviceSN, DeviceSalt 
                FROM [dbo].[Paymode] 
                WHERE (UPPER(PayMode) LIKE @pattern OR UPPER(Description) LIKE @pattern)
                  AND DeviceSN IS NOT NULL AND LTRIM(RTRIM(DeviceSN)) <> ''
                ORDER BY Position ASC
            `);

        if (result.recordset.length > 0) {
            return {
                deviceSn: (result.recordset[0].DeviceSN || '').trim(),
                salt: (result.recordset[0].DeviceSalt || '').trim()
            };
        }

        // Fallback: any paymode with DeviceSN configured
        const fallback = await pool.request().query(`
            SELECT TOP 1 DeviceSN, DeviceSalt 
            FROM [dbo].[Paymode] 
            WHERE DeviceSN IS NOT NULL AND LTRIM(RTRIM(DeviceSN)) <> ''
            ORDER BY Position ASC
        `);

        if (fallback.recordset.length > 0) {
            return {
                deviceSn: (fallback.recordset[0].DeviceSN || '').trim(),
                salt: (fallback.recordset[0].DeviceSalt || '').trim()
            };
        }
    } catch (e) {
        console.error('Error fetching terminal config from Paymode table:', e.message);
    }
    return { deviceSn: '', salt: '' };
}

// ✅ CREATE INSTANCE with config
const yeahpayService = new YeahPayService();

function broadcastTerminalStatus(io, tableId, amount, isCard, result, isSplit, splitRowId, orderId) {
    if (!io) return;
    const targetTableId = tableId || "COUNTER";
    
    let status = "failed";
    let message = "";
    const responseCode = result.code;
    
    if (result.success || responseCode === 0) {
        status = "success";
        message = `✅ $${parseFloat(amount).toFixed(2)} paid successfully`;
    } else if (responseCode === -1027) {
        status = "cancelled";
        message = `❌ Transaction cancelled on terminal`;
    } else if (responseCode === -1028 || responseCode === -1008) {
        status = "failed";
        message = `⏰ Transaction timeout`;
    } else {
        status = "failed";
        message = `❌ ${result.msg || result.error || 'Payment declined'}`;
    }

    console.log(`🔌 [Server] Broadcasting terminal sync for Table ${targetTableId} → Status: ${status}`);
    const resolvedMethod = typeof isCard === 'string'
        ? isCard
        : (isCard ? 'YEAHPAY CARD' : 'YEAHPAY PAYNOW');
    io.emit("terminal_payment_sync", {
        tableId: targetTableId,
        session: {
            tableId: targetTableId,
            status,
            message,
            method: resolvedMethod,
            total: parseFloat(amount) || 0,
            isSplit: !!isSplit,
            splitRowId,
            bizOrderId: result.bizOrderId || result.paymentIdentity || null,
            paymentIdentity: result.bizOrderId || result.paymentIdentity || null,
            referenceNo: result.referenceNo || null,
            orderId: orderId || null,
        }
    });
}

async function handleYeahPayCharge({ req, res, modeLabel, configKey, invokeFn }) {
    let { amount, deviceSn, salt, tableId, isSplit, splitRowId, bizOrderId, orderId } = req.body;
    try {
        const pool = await poolPromise;
        const tenantDb = getTenantDb(req);

        // Recovery: if this bizOrderId was already charged, return recorded charge without re-charging terminal
        if (bizOrderId) {
            const existingCharge = await lookupYeahPayCharge({ pool, tenantDb, bizOrderId }).catch(() => null);
            if (existingCharge && existingCharge.status === 'CHARGED') {
                const recovered = {
                    success: true,
                    code: 0,
                    msg: 'Recovered existing terminal charge',
                    bizOrderId: existingCharge.bizOrderId,
                    paymentIdentity: existingCharge.bizOrderId,
                    referenceNo: existingCharge.referenceNo || null,
                    recovered: true,
                };
                broadcastTerminalStatus(req.io, tableId, amount, modeLabel, recovered, isSplit, splitRowId, orderId || existingCharge.orderId);
                return res.json(recovered);
            }
        }

        if (!deviceSn || !salt) {
            const cfg = await resolveTerminalConfig(configKey);
            deviceSn = deviceSn || cfg.deviceSn;
            salt = salt || cfg.salt;
        }

        if (!deviceSn) {
            return res.status(400).json({
                success: false,
                code: -1,
                msg: 'DeviceSN is not configured in Paymode table'
            });
        }

        const result = await invokeFn({ amount, deviceSn, salt, appId: FIXED_APP_ID, bizOrderId });
        const paymentIdentity = result.bizOrderId || bizOrderId || null;

        if ((result.success || result.code === 0) && paymentIdentity) {
            try {
                await recordYeahPayCharge({
                    pool,
                    tenantDb,
                    bizOrderId: paymentIdentity,
                    referenceNo: result.referenceNo || null,
                    amount,
                    deviceSn,
                    tableId,
                    orderId,
                    method: modeLabel,
                    status: 'CHARGED',
                });
            } catch (recErr) {
                console.warn('⚠️ [YeahPay] Failed to persist terminal charge record:', recErr.message);
            }
        }

        const enrichedResult = {
            ...result,
            bizOrderId: paymentIdentity,
            paymentIdentity,
        };

        broadcastTerminalStatus(req.io, tableId, amount, modeLabel, enrichedResult, isSplit, splitRowId, orderId);
        return res.json(enrichedResult);
    } catch (error) {
        const failResult = { success: false, code: -1, msg: error.message };
        broadcastTerminalStatus(req.io, tableId, amount, modeLabel, failResult, isSplit, splitRowId, orderId);
        return res.status(500).json(failResult);
    }
}

// YeahPay PayNow Payment
router.post('/paynow-payment', (req, res) =>
    handleYeahPayCharge({
        req,
        res,
        modeLabel: 'YEAHPAY PAYNOW',
        configKey: false,
        invokeFn: (opts) => yeahpayService.processPayNowPayment(opts),
    })
);

// YeahPay Card Payment
router.post('/card-payment', (req, res) =>
    handleYeahPayCharge({
        req,
        res,
        modeLabel: 'YEAHPAY CARD',
        configKey: true,
        invokeFn: (opts) => yeahpayService.processCardPayment(opts),
    })
);

// Generic Kiosk /pay endpoint alias mapping to paynow or card
router.post('/pay', async (req, res) => {
    const { action, payWay } = req.body;
    const isCard = payWay === "CARD" || (action && action.includes("CARD"));
    return handleYeahPayCharge({
        req,
        res,
        modeLabel: isCard ? 'YEAHPAY CARD' : 'YEAHPAY PAYNOW',
        configKey: isCard,
        invokeFn: (opts) => isCard
            ? yeahpayService.processCardPayment(opts)
            : yeahpayService.processPayNowPayment(opts),
    });
});

// YeahPay WeChat Pay Payment (WXZF)
router.post('/wechat-payment', (req, res) =>
    handleYeahPayCharge({
        req,
        res,
        modeLabel: 'YEAHPAY WECHAT PAY',
        configKey: '%WECHAT%',
        invokeFn: (opts) => yeahpayService.processWeChatPayment(opts),
    })
);

// YeahPay Alipay Payment (ZFBZF)
router.post('/alipay-payment', (req, res) =>
    handleYeahPayCharge({
        req,
        res,
        modeLabel: 'YEAHPAY ALIPAY',
        configKey: '%ALIPAY%',
        invokeFn: (opts) => yeahpayService.processAlipayPayment(opts),
    })
);

// Order Inquiry (TRADE.QUERY.ORDER)
router.post('/query', async (req, res) => {
    try {
        let { bizOrderId, bizRefundId, deviceSn, salt, tableId, orderId, amount, method } = req.body;
        if (!bizOrderId) {
            return res.status(400).json({ success: false, code: -1, msg: 'bizOrderId is required for order inquiry' });
        }
        const pool = await poolPromise;
        const tenantDb = getTenantDb(req);

        if (!deviceSn || !salt) {
            const config = await resolveTerminalConfig(false);
            deviceSn = deviceSn || config.deviceSn;
            salt = salt || config.salt;
        }
        if (!deviceSn) {
            return res.status(400).json({ success: false, code: -1, msg: 'DeviceSN is not configured in Paymode table' });
        }
        const result = await yeahpayService.queryOrder({
            bizOrderId,
            bizRefundId: bizRefundId || '',
            deviceSn,
            salt,
            appId: FIXED_APP_ID
        });

        if (result.success || result.code === 0) {
            try {
                await recordYeahPayCharge({
                    pool,
                    tenantDb,
                    bizOrderId,
                    referenceNo: result.referenceNo || null,
                    amount: amount || 0,
                    deviceSn,
                    tableId: tableId || '',
                    orderId: orderId || '',
                    method: method || 'YEAHPAY PAYNOW',
                    status: 'CHARGED',
                });
            } catch (recErr) {
                console.warn('⚠️ [YeahPay /query] Failed to persist recovered charge:', recErr.message);
            }
        }

        res.json({
            ...result,
            bizOrderId,
            paymentIdentity: bizOrderId,
        });
    } catch (error) {
        res.status(500).json({ success: false, code: -1, msg: error.message });
    }
});

// Safe fail-closed /cancel endpoint (never falsely report unconfirmed cancel as cancelled)
router.post('/cancel', async (req, res) => {
    res.status(501).json({
        success: false,
        status: "CANCEL_UNCONFIRMED",
        code: "CANCEL_UNAVAILABLE",
        msg: "Terminal cancellation cannot be confirmed remotely. Check terminal screen."
    });
});

module.exports = router;
