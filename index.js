const express = require("express");
const axios = require("axios");
const fs = require("fs");
const bodyParser = require("body-parser");
const dotenv = require("dotenv");
const cors = require("cors");
dotenv.config();

const app = express();
app.use(bodyParser.json());
app.use(cors());

const authBase = "https://appcenter.intuit.com/connect/oauth2";
const tokenUrl = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const apiBase = "https://sandbox-quickbooks.api.intuit.com/v3/company/";
const scopes = [
  "com.intuit.quickbooks.accounting",
  "openid",
  "profile",
  "email",
  "phone",
  "address"
].join(" ");

const customerMapPath = "./customers.json";
const tokenPath = "./tokens.json";

// ✅ Helper to build note with reservation note + special offer
function buildPrivateNote(note, specialOffer) {
  let result = "";
  if (note) result += `Note: ${note}\n`;
  if (specialOffer) {
    const specialMap = {
      "2plus1": "Pay 2 Nights Get 1 Free",
      "4plus3": "Pay 4 Nights Get 3 Free"
    };
    result += `Special Offer: ${specialMap[specialOffer] || specialOffer}\n`;
  }
  return result.trim();
}

// ✅ Load and refresh access token if expired
async function getAccessToken() {
  if (!fs.existsSync(tokenPath)) throw new Error("Not authenticated with QuickBooks.");
  const tokens = JSON.parse(fs.readFileSync(tokenPath, "utf-8"));

  if (Date.now() < tokens.expires_at) {
    return tokens;
  }

  const res = await axios.post(tokenUrl, new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token
  }), {
    headers: {
      Authorization: "Basic " + Buffer.from(`${process.env.CLIENT_ID}:${process.env.CLIENT_SECRET}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded"
    }
  });

  const updated = {
    ...tokens,
    access_token: res.data.access_token,
    expires_at: Date.now() + res.data.expires_in * 1000
  };

  fs.writeFileSync(tokenPath, JSON.stringify(updated, null, 2));
  return updated;
}

// ✅ Step 1: User visits this to authorize app
app.get("/auth", (req, res) => {
  const state = Math.random().toString(36).substring(7);
  const authUrl = `${authBase}?client_id=${process.env.CLIENT_ID}&redirect_uri=${process.env.REDIRECT_URI}&response_type=code&scope=${encodeURIComponent(scopes)}&state=${state}`;
  res.send(`<a href="${authUrl}" target="_blank">Click here to authorize QuickBooks</a>`);
});

// ✅ Step 2: OAuth callback with code → save tokens
app.get("/callback", async (req, res) => {
  const { code, realmId } = req.query;
  if (!code || !realmId) return res.send("Missing code or realmId");

  try {
    const result = await axios.post(tokenUrl, new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: process.env.REDIRECT_URI
    }), {
      headers: {
        Authorization: "Basic " + Buffer.from(`${process.env.CLIENT_ID}:${process.env.CLIENT_SECRET}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded"
      }
    });

    const tokenData = {
      access_token: result.data.access_token,
      refresh_token: result.data.refresh_token,
      expires_at: Date.now() + result.data.expires_in * 1000,
      realmId
    };

    fs.writeFileSync(tokenPath, JSON.stringify(tokenData, null, 2));
    res.send("✅ QuickBooks Authorized. You can now push payments.");
  } catch (err) {
    console.error(err.response?.data || err);
    res.status(500).send("❌ QuickBooks auth failed.");
  }
});

// ✅ Step 3: Push new payment to QuickBooks
app.post("/payment-to-quickbooks", async (req, res) => {
  const {
    name, email, phone, address, customerNumber,
    amount, receiptNumber, date,
    room, checkin, checkout, notes, specialOffer
  } = req.body;

  try {
    const tokens = await getAccessToken();
    const config = {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      }
    };

    let customerMap = {};
    if (fs.existsSync(customerMapPath)) {
      customerMap = JSON.parse(fs.readFileSync(customerMapPath, "utf-8"));
    }

    const key = `${name}_${email}`;
    let customerId;

    if (customerMap[key]) {
      customerId = customerMap[key];
    } else {
      const customer = await axios.post(`${apiBase}${tokens.realmId}/customer`, {
        DisplayName: name,
        PrimaryEmailAddr: { Address: email },
        PrimaryPhone: { FreeFormNumber: phone },
        BillAddr: { Line1: address || "N/A" },
        AlternatePhone: { FreeFormNumber: phone },
        ResaleNum: customerNumber || ""
      }, config);

      customerId = customer.data.Customer.Id;
      customerMap[key] = customerId;
      fs.writeFileSync(customerMapPath, JSON.stringify(customerMap, null, 2));
    }

    const salesReceipt = await axios.post(`${apiBase}${tokens.realmId}/salesreceipt`, {
      CustomerRef: { value: customerId },
      TxnDate: date,
      DocNumber: `${receiptNumber}`, // No hashtags
      PrivateNote: buildPrivateNote(notes, specialOffer),
      Line: [{
        Amount: amount,
        DetailType: "SalesItemLineDetail",
        Description: `Room: ${room} | Check-in: ${checkin} | Check-out: ${checkout}`,
        SalesItemLineDetail: {
          ItemRef: { value: "123", name: "Guest House Accommodation - Single Bed" }, // Replace with actual ID from QuickBooks
          TaxInclusiveAmt: true,
          TaxCodeRef: { value: "VATGH" } // Replace with actual VAT code
        }
      }]
    }, config);

    res.json({ success: true, receiptId: salesReceipt.data.SalesReceipt.Id });
  } catch (err) {
    console.error("❌ QuickBooks Error:", err.response?.data || err);
    res.status(500).send("Failed to push payment to QuickBooks");
  }
});

// ✅ Start server
app.listen(3000, () => {
  console.log("🚀 Server running at http://localhost:3000");
  console.log("🔑 Visit http://localhost:3000/auth to authorize QuickBooks");
});
