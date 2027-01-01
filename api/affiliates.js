/**
 * Retired affiliate program: replaced by /api/ambassadors.
 *
 * affiliate-track.js still pings here the first time a browser opens a creator link. Active
 * ambassadors see those as visitor counts. Everything else, including the old 40% signup, points at the new program.
 */
const { json, readBody, checkRateLimit, clientIp } = require("./_lib/http");

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});
  const body = req.method === "POST" ? readBody(req) : null;
  if (body?.action === "track") {
    let tracked = false;
    const ip = clientIp(req);
    // Always a quiet 200: nobody's page visit should show an error over this.
    if (checkRateLimit(`ambassador-visit:${ip}`, 30).allowed && require("./_lib/auth").initFirebaseAdmin()) {
      tracked = await require("./_lib/ambassador-audience")
        .recordVisit({ ref: body.ref, source: body.source, ip, agent: req.headers?.["user-agent"] })
        .catch((err) => { console.warn("visit not counted:", err.message || err); return false; });
    }
    return json(res, 200, { tracked });
  }
  return json(res, 410, {
    detail: "The affiliate program is now the ambassador program: https://www.supercompress.dev/ambassadors",
  });
};
