WhatsApp AI Bot - Global Skills

This project is a WhatsApp chatbot powered by Ollama (local AI) that acts as a virtual advisor for a training center/company.

Key features:

- WhatsApp integration using Baileys library
- Local AI responses via Ollama (configurable models like phi3)
- Conversation memory to track user history
- Formation context-aware responses using formations.json
- Company info integration using company.json
- Web API (Express on port 3000) to send chat messages programmatically
- QR code or pairing code authentication for WhatsApp
- TLS certificate error handling for corporate environments
The bot receives messages from users, queries the local Ollama AI with relevant context (company info, formations, conversation history), and sends back natural language responses.
