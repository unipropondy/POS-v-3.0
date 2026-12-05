const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });
const { getPaymentGatewayMode } = require("./utils/stagingGuard");

// Enforce mock-only non-NETS gateway config in staging (no live production URLs or keys)
getPaymentGatewayMode();

module.exports = {
    appId: process.env.APP_ID || 'STAGING_MOCK_APP',
    paymentGatewayMode: 'mock',
    syncApiUrl: process.env.YEAHPAY_SYNC_URL || 'mock://yeahpay.staging.local/sync',
    asyncApiUrl: process.env.YEAHPAY_ASYNC_URL || 'mock://yeahpay.staging.local/async',
    serverPublicKeyPem: process.env.YEAHPAY_SERVER_PUBLIC_KEY || '',
    clientPrivateKeyPem: process.env.YEAHPAY_CLIENT_PRIVATE_KEY || '',
};
