/**
 * Retired affiliate program: replaced by /api/ambassadors.
 *
 * Cached pages still send a visit ping here (affiliate-track.js), so that stays a quiet 200.
 * Everything else, including the old 40% signup, points at the new program.
 */
const { json, readBody } = require("./_lib/http");

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") return json(res, 204, {});
  if (req.method === "POST" && readBody(req)?.action === "track") {
    return json(res, 200, { tracked: false });
  }
  return json(res, 410, {
    detail: "The affiliate program is now the ambassador program: https://www.supercompress.dev/ambassadors",
  });
};
