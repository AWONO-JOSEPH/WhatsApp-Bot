const fs = require("fs");
const path = require("path");

const memoryPath = path.join(__dirname, "sessions.json");

function loadMemory() {
  return JSON.parse(fs.readFileSync(memoryPath, "utf8"));
}

function saveMemory(data) {
  fs.writeFileSync(memoryPath, JSON.stringify(data, null, 2));
}

function getUserMemory(phone) {

  const memory = loadMemory();

  if (!memory[phone]) {

    memory[phone] = {
      historique: []
    };

    saveMemory(memory);
  }

  return memory[phone];
}

function updateUserMemory(phone, newMessage) {

  const memory = loadMemory();

  if (!memory[phone]) {

    memory[phone] = {
      historique: []
    };

  }

  memory[phone].historique.push(newMessage);

  if (memory[phone].historique.length > 10) {
    memory[phone].historique.shift();
  }

  saveMemory(memory);
}

module.exports = {
  getUserMemory,
  updateUserMemory
};