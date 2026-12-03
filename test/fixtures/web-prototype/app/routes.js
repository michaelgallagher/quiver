const express = require("express");
const router = express.Router();

router.post("/pages/apply/name", function (req, res) {
  res.redirect("/pages/apply/eligible");
});

router.post("/pages/apply/eligible-answer", function (req, res) {
  if (req.session.data.eligible === "no") {
    res.redirect("/pages/apply/not-eligible");
  } else {
    res.redirect("/pages/apply/check-answers");
  }
});

module.exports = router;
