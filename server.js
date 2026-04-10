require("dotenv").config();
var express = require("express");
var cors = require("cors");
var axios = require("axios");
var path = require("path");
var app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

var SHIPSTATION_API_KEY = process.env.SHIPSTATION_API_KEY;
var UPS_CLIENT_ID = process.env.UPS_CLIENT_ID;
var UPS_CLIENT_SECRET = process.env.UPS_CLIENT_SECRET;
var UPS_ACCOUNT_NUMBER = process.env.UPS_ACCOUNT_NUMBER;
var DAYS_THRESHOLD = process.env.DAYS_THRESHOLD || 7;
var PORT = process.env.PORT || 3001;

var upsToken = null;
var upsTokenExpiry = 0;

function getUPSToken() {
  if (upsToken && Date.now() < upsTokenExpiry) {
    return Promise.resolve(upsToken);
  }
  return axios.post(
    "https://onlinetools.ups.com/security/v1/oauth/token",
    "grant_type=client_credentials",
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      auth: { username: UPS_CLIENT_ID, password: UPS_CLIENT_SECRET }
    }
  ).then(function(response) {
    upsToken = response.data.access_token;
    upsTokenExpiry = Date.now() + (response.data.expires_in - 300) * 1000;
    console.log("UPS OAuth token acquired");
    return upsToken;
  }).catch(function(err) {
    console.error("UPS OAuth failed:", err.response ? err.response.data : err.message);
    throw new Error("UPS authentication failed");
  });
}

function trackUPS(trackingNumber) {
  return getUPSToken().then(function(token) {
    return axios.get(
      "https://onlinetools.ups.com/api/track/v1/details/" + trackingNumber,
      {
        headers: {
          Authorization: "Bearer " + token,
          transId: "t-" + Date.now(),
          transactionSrc: "oxiline"
        },
        params: { locale: "en_US" }
      }
    ).then(function(response) {
      var shipment = response.data && response.data.trackResponse && response.data.trackResponse.shipment;
      var pkg = shipment && shipment[0] && shipment[0]["package"] && shipment[0]["package"][0];
      if (!pkg) return { status: "Unknown", lastScan: "No data", exception: null, estimatedDelivery: null, activities: [] };

      var activities = pkg.activity || [];
      var last = activities[0];
      var lastScan = "No scans";
      if (last) {
        var d = last.date || "";
        var fd = d ? d.slice(0,4) + "-" + d.slice(4,6) + "-" + d.slice(6,8) : "";
        var desc = last.status && last.status.description ? last.status.description : "";
        var city = last.location && last.location.address && last.location.address.city ? last.location.address.city : "";
        var state = last.location && last.location.address && last.location.address.stateProvince ? last.location.address.stateProvince : "";
        lastScan = fd + " - " + desc + ", " + city + ", " + state;
      }

      var currentStatus = pkg.currentStatus || {};
      var statusType = currentStatus.type || "";
      var status = "In Transit";
      if (statusType === "D") status = "Delivered";
      else if (statusType === "X") status = "Exception";
      else if (statusType === "RS") status = "Returned to Sender";

      var exception = null;
      if (statusType === "X" || statusType === "MV") {
        exception = currentStatus.description || null;
      }

      var estimatedDelivery = null;
      var delDate = pkg.deliveryDate && pkg.deliveryDate[0] && pkg.deliveryDate[0].date;
      if (delDate) {
        estimatedDelivery = delDate.slice(0,4) + "-" + delDate.slice(4,6) + "-" + delDate.slice(6,8);
      }

      var actList = activities.slice(0, 10).map(function(a) {
        return {
          date: a.date,
          description: a.status && a.status.description ? a.status.description : "",
          city: a.location && a.location.address && a.location.address.city ? a.location.address.city : "",
          state: a.location && a.location.address && a.location.address.stateProvince ? a.location.address.stateProvince : ""
        };
      });

      return { status: status, lastScan: lastScan, exception: exception, estimatedDelivery: estimatedDelivery, activities: actList };
    }).catch(function(err) {
      var errMsg = "API error";
      if (err.response && err.response.data && err.response.data.response && err.response.data.response.errors && err.response.data.response.errors[0]) {
        errMsg = err.response.data.response.errors[0].message;
      }
      return { status: "Error", lastScan: "Failed", exception: errMsg, estimatedDelivery: null, activities: [] };
    });
  });
}

function getSSShipments(daysBack, page, pageSize) {
  var sinceDate = new Date(Date.now() - daysBack * 86400000).toISOString();
  return axios.get("https://api.shipstation.com/v2/shipments", {
    headers: { "api-key": SHIPSTATION_API_KEY },
    params: { ship_date_start: sinceDate, carrier_code: "ups", sort_by: "ship_date", sort_dir: "desc", page: page, page_size: pageSize }
  }).then(function(r) { return r.data; });
}

function getSSOrder(orderId) {
  return axios.get("https://api.shipstation.com/v2/orders/" + orderId, {
    headers: { "api-key": SHIPSTATION_API_KEY }
  }).then(function(r) { return r.data; }).catch(function() { return null; });
}

function fileClaim(claimData) {
  return getUPSToken().then(function(token) {
    return axios.post("https://onlinetools.ups.com/api/claims/v1/claims", {
      claimType: claimData.claimType === "lost" ? "LOST" : "DAMAGE",
      shipperNumber: UPS_ACCOUNT_NUMBER,
      trackingNumber: claimData.trackingNumber,
      shippingDate: claimData.shipDate,
      claimAmount: { currencyCode: "USD", monetaryValue: claimData.claimAmount },
      claimantName: "Oxiline LLC",
      claimantAddress: { addressLine: ["140 NW 37th Street"], city: "Miami", stateProvinceCode: "FL", postalCode: "33127", countryCode: "US" },
      claimantPhone: { number: "3051234567" },
      claimantEmail: "claims@oxiline.com",
      description: claimData.description
    }, {
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        transId: "c-" + Date.now(),
        transactionSrc: "oxiline"
      }
    }).then(function(r) {
      return { success: true, claimNumber: (r.data && r.data.claimNumber) || "PENDING", data: r.data };
    }).catch(function(err) {
      var errMsg = "Claims API not available";
      if (err.response && err.response.data && err.response.data.response && err.response.data.response.errors && err.response.data.response.errors[0]) {
        errMsg = err.response.data.response.errors[0].message;
      }
      return {
        success: false,
        error: errMsg,
        manualClaimData: {
          trackingNumber: claimData.trackingNumber,
          claimType: claimData.claimType,
          amount: claimData.claimAmount,
          portalUrl: "https://www.ups.com/claims"
        }
      };
    });
  });
}

function fmtAddr(s) {
  if (!s) return "N/A";
  return [s.street1, s.street2, s.city, s.state, s.postal_code].filter(Boolean).join(", ") || "N/A";
}

function sleep(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

// === ROUTES ===

app.get("/api/status", function(req, res) {
  var result = {
    shipstation: { configured: !!SHIPSTATION_API_KEY, connected: false },
    ups: { configured: !!(UPS_CLIENT_ID && UPS_CLIENT_SECRET), connected: false, accountNumber: UPS_ACCOUNT_NUMBER || "NOT SET" }
  };

  var p1 = axios.get("https://api.shipstation.com/v2/shipments?page_size=1", {
    headers: { "api-key": SHIPSTATION_API_KEY }
  }).then(function() {
    result.shipstation.connected = true;
  }).catch(function(e) {
    result.shipstation.error = e.response ? e.response.status : e.message;
  });

  var p2 = getUPSToken().then(function() {
    result.ups.connected = true;
  }).catch(function(e) {
    result.ups.error = e.message;
  });

  Promise.all([p1, p2]).then(function() {
    res.json(result);
  });
});

app.get("/api/shipments/flagged", function(req, res) {
  var daysBack = parseInt(req.query.days_back) || 30;
  var threshold = parseInt(req.query.threshold) || parseInt(DAYS_THRESHOLD);

  var allShipments = [];
  var page = 1;

  function fetchPage() {
    return getSSShipments(daysBack, page, 100).then(function(data) {
      var shipments = data.shipments || [];
      allShipments = allShipments.concat(shipments);
      if (shipments.length === 100 && page < 10) {
        page++;
        return fetchPage();
      }
    });
  }

  fetchPage().then(function() {
    console.log("Found " + allShipments.length + " UPS shipments");
    var flagged = [];
    var index = 0;

    function processNext() {
      if (index >= allShipments.length) {
        console.log(flagged.length + " flagged for claims");
        return res.json({ total: allShipments.length, flagged: flagged.length, threshold: threshold, shipments: flagged });
      }

      var sh = allShipments[index];
      index++;
      var tn = sh.tracking_number;
      if (!tn) return processNext();

      var sd = sh.ship_date ? sh.ship_date.split("T")[0] : "";
      var dit = Math.floor((Date.now() - new Date(sd).getTime()) / 86400000);
      if (dit < threshold) return processNext();

      return trackUPS(tn).then(function(tr) {
        if (tr.status === "Delivered") return processNext();

        var orderPromise = sh.order_id ? getSSOrder(sh.order_id) : Promise.resolve(null);
        return orderPromise.then(function(od) {
          var fr = "";
          if (tr.status === "Exception") fr = "UPS Exception - " + (tr.exception || "Unknown");
          else if (tr.status === "Returned to Sender") fr = "Returned to Sender";
          else fr = "Exceeded transit threshold (" + dit + " days)";

          var items = [];
          if (od && od.items) {
            items = od.items.map(function(i) {
              return { name: i.name || "Unknown", qty: i.quantity || 1, sku: i.sku || "N/A", unitPrice: i.unit_price || 0 };
            });
          }

          var custName = "N/A";
          var custEmail = "N/A";
          var custAddr = "N/A";
          if (od && od.ship_to) {
            custName = od.ship_to.name || "N/A";
            custEmail = od.customer_email || "N/A";
            custAddr = fmtAddr(od.ship_to);
          } else if (sh.ship_to) {
            custName = sh.ship_to.name || "N/A";
            custAddr = fmtAddr(sh.ship_to);
          }

          flagged.push({
            id: sh.shipment_id || ("SHP-" + tn.slice(-6)),
            orderNumber: (od && od.order_number) || sh.order_number || "N/A",
            trackingNumber: tn,
            carrier: "ups",
            shipDate: sd,
            estimatedDelivery: tr.estimatedDelivery || "Unknown",
            orderValue: (od && od.order_total) || sh.insurance_value || 0,
            items: items,
            customer: { name: custName, email: custEmail, address: custAddr },
            upsStatus: tr.status,
            upsLastScan: tr.lastScan,
            upsException: tr.exception,
            daysInTransit: dit,
            flagReason: fr,
            activities: tr.activities || []
          });

          return sleep(300).then(processNext);
        });
      });
    }

    return processNext();
  }).catch(function(err) {
    console.error("Error:", err.message);
    res.status(500).json({ error: err.message });
  });
});

app.get("/api/track/:tn", function(req, res) {
  trackUPS(req.params.tn).then(function(result) {
    res.json(result);
  }).catch(function(err) {
    res.status(500).json({ error: err.message });
  });
});

app.post("/api/claims/file", function(req, res) {
  var tn = req.body.trackingNumber;
  var sd = req.body.shipDate;
  var ct = req.body.claimType || "lost";
  var ca = req.body.claimAmount;
  var desc = req.body.description || ("Lost package " + tn);

  if (!tn || !ca) return res.status(400).json({ error: "trackingNumber and claimAmount required" });

  fileClaim({
    trackingNumber: tn,
    shipDate: sd,
    claimType: ct,
    claimAmount: parseFloat(ca).toFixed(2),
    description: desc
  }).then(function(result) {
    res.json(result);
  }).catch(function(err) {
    res.status(500).json({ error: err.message });
  });
});

app.post("/api/claims/bulk", function(req, res) {
  var claims = req.body.claims;
  if (!Array.isArray(claims) || claims.length === 0) {
    return res.status(400).json({ error: "Provide array of claims" });
  }

  var results = [];
  var idx = 0;

  function next() {
    if (idx >= claims.length) {
      return res.json({ total: claims.length, results: results });
    }
    var c = claims[idx];
    idx++;
    fileClaim(c).then(function(r) {
      r.trackingNumber = c.trackingNumber;
      results.push(r);
      return sleep(500).then(next);
    }).catch(function(err) {
      results.push({ trackingNumber: c.trackingNumber, success: false, error: err.message });
      return next();
    });
  }

  next();
});

app.listen(PORT, function() {
  console.log("=== UPS Claims Dashboard ===");
  console.log("Port: " + PORT);
  console.log("ShipStation: " + (SHIPSTATION_API_KEY ? "OK" : "MISSING"));
  console.log("UPS: " + (UPS_CLIENT_ID ? "OK" : "MISSING"));
  console.log("Account: " + (UPS_ACCOUNT_NUMBER || "MISSING"));
  console.log("Threshold: " + DAYS_THRESHOLD + "d");
  console.log("Open http://localhost:" + PORT);
});
