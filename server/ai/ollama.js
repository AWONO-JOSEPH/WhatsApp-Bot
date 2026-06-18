const axios = require("axios");
const fs = require("fs");
const path = require("path");

const systemPrompt = fs.readFileSync(
  path.join(__dirname, "../prompts/systemPrompt.txt"),
  "utf8"
);
const {
  getUserMemory,
  updateUserMemory
} = require("../memory/memory");
const {
  selectFormationContext,
  buildCompactFormationSummary,
} = require("./formation-context");

const formations = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../data/formations.json"),
    "utf8"
  )
);

const company = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../data/company.json"),
    "utf8"
  )
);

const companyJson = JSON.stringify(company, null, 2);

/** Délai max pour /api/generate (ms). Avec un prompt réduit, la réponse arrive en général bien avant. */
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 90000;

const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "phi3";

const OLLAMA_NUM_PREDICT = Number(process.env.OLLAMA_NUM_PREDICT) || 448;

const OLLAMA_NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 8192;

const OLLAMA_TEMPERATURE = Number.isFinite(Number(process.env.OLLAMA_TEMPERATURE))
  ? Number(process.env.OLLAMA_TEMPERATURE)
  : 0.4;

function buildFormationsPromptSection(userMessage) {
  const ctx = selectFormationContext(userMessage, formations);
  if (ctx.kind === "blocks") {
    return `Données formations pertinentes (JSON — ne cite que ce qui s’y trouve) :\n\n${JSON.stringify(
      ctx.blocks,
      null,
      2
    )}`;
  }
  return `Résumé formations (aperçu — le prospect n’a pas précisé de filière ; réponds avec ces éléments et demande une précision si besoin) :\n\n${buildCompactFormationSummary(
    formations
  )}`;
}

async function askAI(phone, message) {
  try {
    const userMemory = getUserMemory(phone);
    const historiqueSlice = userMemory.historique.slice(-4);

    const fullPrompt = `
${systemPrompt}

${buildFormationsPromptSection(message)}

Fiche établissement (coordonnées, adresses, site, agrément, etc.) :

${companyJson}

Historique récent (4 derniers échanges — ne répète pas inutilement) :

${JSON.stringify(historiqueSlice)}

Consignes données :
- Base-toi sur ces données pour répondre ; n’invente pas de chiffres ou de modalités qui n’y figurent pas.
- Si une précision manque vraiment dans les données, tu peux l’indiquer honnêtement puis proposer qu’une conseillère confirme sur place ou par téléphone — sans remplacer toute ta réponse par ce renvoi.
- Une seule réponse du assistant pour ce message utilisateur (un seul texte continu).

Utilisateur: ${message}

Assistant:
`;

    const response = await axios.post(
      "http://localhost:11434/api/generate",
      {
        model: OLLAMA_MODEL,
        prompt: fullPrompt,
        stream: false,
        options: {
          num_predict: OLLAMA_NUM_PREDICT,
          num_ctx: OLLAMA_NUM_CTX,
          temperature: OLLAMA_TEMPERATURE,
        },
      },
      { timeout: OLLAMA_TIMEOUT_MS }
    );

    const raw = response?.data?.response;
    if (typeof raw !== "string" || !raw.trim()) {
      console.error("[ollama] Réponse vide ou invalide", {
        hasData: Boolean(response?.data),
        keys: response?.data ? Object.keys(response.data) : [],
      });
      const emptyMsg =
        "Je n’ai pas reçu de réponse du service. Merci de réessayer dans un instant.";
      updateUserMemory(phone, {
        user: message,
        assistant: emptyMsg,
      });
      return emptyMsg;
    }

    const trimmed = raw.trim();
    updateUserMemory(phone, {
      user: message,
      assistant: trimmed,
    });

    return trimmed;
  } catch (error) {
    console.error("[ollama]", error.message || error, {
      code: error.code,
      status: error.response?.status,
    });

    let userMsg = "Désolé, une erreur est survenue.";
    if (axios.isAxiosError(error)) {
      if (error.code === "ECONNABORTED") {
        userMsg =
          "La réponse met trop longtemps à être générée (service Ollama surchargé ou modèle trop lourd pour cette machine). Réessayez dans un instant, ou utilisez un modèle plus léger (ex. phi3:mini) avec la variable OLLAMA_MODEL.";
      } else if (error.response?.status === 404) {
        userMsg =
          "Le modèle demandé n’a pas été trouvé dans Ollama. Vérifiez qu’il est installé (ex. ollama pull phi3).";
      } else if (!error.response) {
        userMsg =
          "Le service de réponse (Ollama) semble indisponible. Vérifiez qu’il est démarré sur cette machine.";
      }
    }

    updateUserMemory(phone, {
      user: message,
      assistant: userMsg,
    });
    return userMsg;
  }
}

module.exports = askAI;