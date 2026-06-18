require("dotenv").config();

const express = require("express");
const askAI = require("./ai/ollama");
const startBot = require("./whatsapp/bot");

const app = express();

app.use(express.json());

app.get("/", (req, res) => {
  res.send("Global Skills AI Bot running...");
});

app.get("/chat", (req, res) => {
  res.send("Use POST request for chat.");
});

app.post("/chat", async (req, res) => {
  const { phone, message } = req.body;

  const reply = await askAI(phone, message);

  res.json({
    reply,
  });
});

startBot();

app.listen(3000, () => {
  console.log("Server running on port 3000");
});