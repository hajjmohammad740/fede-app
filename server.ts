import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import multer from "multer";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const pdf = require("pdf-parse");
const mammoth = require("mammoth");

import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = 3000;

// Middleware to check if user is admin (simple static token check)
const authenticateAdmin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const authHeader = req.headers.authorization;
  if (authHeader === "Bearer static-admin-token") {
    next();
  } else {
    res.status(401).json({ error: "Unauthorized: Admin access required" });
  }
};

let genAI: GoogleGenAI | null = null;

function getAI() {
  if (!genAI) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === "MY_GEMINI_API_KEY") {
      throw new Error("GEMINI_API_KEY is missing or using placeholder value in .env");
    }
    genAI = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return genAI;
}

app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ extended: true, limit: "100mb" }));

// In-memory store
interface DocumentChunk {
  text: string;
  source: string;
}

const documentStore: DocumentChunk[] = [
  {
    source: "Thesis_Core_Info.txt",
    text: `Project: Federated Learning for Health Outbreak Detection Using Multi-Platform Data Sources. 
    Authors: Malek W. Srouji, Mohammad F. Hajj. 
    University: Lebanese International University.
    Abstract: Federated Learning (FL) allows collaborative training on sensitive health data without centralizing it. It addresses privacy concerns (GDPR/HIPAA) and data heterogeneity (non-IID).
    Architecture: Two-tier system with client nodes (hospitals/data providers) and a central aggregation server. 
    Data Sources: Social media (Twitter, etc.), search queries (Google Trends), and clinical records.
    Goal: Early detection of health outbreaks by fusing multi-source digital signals.`
  }
];
const indexedFiles = new Set<string>(["Thesis_Core_Info.txt"]);

const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

// API Routes
app.get("/api/files", (req, res) => {
  res.json({ files: Array.from(indexedFiles) });
});

app.delete("/api/files/:filename", authenticateAdmin, (req, res) => {
  const { filename } = req.params;
  if (indexedFiles.has(filename)) {
    // Remove from filenames set
    indexedFiles.delete(filename);
    
    // Remove all chunks associated with this source
    // We filter the documentStore in place
    let i = documentStore.length;
    while (i--) {
      if (documentStore[i].source === filename) {
        documentStore.splice(i, 1);
      }
    }
    
    console.log(`[API] Deleted file: ${filename}. Remaining chunks: ${documentStore.length}`);
    return res.json({ message: "File deleted successfully", files: Array.from(indexedFiles) });
  }
  res.status(404).json({ error: "File not found" });
});

app.post("/api/upload", authenticateAdmin, (req, res, next) => {
  upload.array("files")(req, res, (err) => {
    if (err) {
      console.error("[Multer Error]", err);
      return res.status(400).json({ error: `Upload failed: ${err.message}` });
    }
    next();
  });
}, async (req, res) => {
  const files = req.files as Express.Multer.File[];
  console.log(`[API] Processing ${files?.length || 0} files`);
  
  if (!files || files.length === 0) {
    return res.status(400).json({ error: "No files found" });
  }

  const results = [];

  for (const file of files) {
    let text = "";
    const ext = path.extname(file.originalname).toLowerCase();

    try {
      if (ext === ".pdf") {
        const data = await pdf(file.buffer);
        text = data.text;
      } else if (ext === ".docx") {
        const result = await mammoth.extractRawText({ buffer: file.buffer });
        text = result.value;
      } else {
        text = file.buffer.toString("utf-8");
      }

      if (text && text.trim().length > 10) {
        // Simple chunking
        const chunks = text.split(/\n\s*\n/).map(c => c.trim()).filter(c => c.length > 20);
        
        if (chunks.length === 0) chunks.push(text.substring(0, 5000));

        chunks.forEach(chunk => {
          documentStore.push({ text: chunk, source: file.originalname });
        });
        indexedFiles.add(file.originalname);
        results.push({ name: file.originalname, status: "success" });
      } else {
        results.push({ name: file.originalname, status: "error", message: "File is empty or unreadable" });
      }
    } catch (err: any) {
      console.error(`[API] Error on ${file.originalname}:`, err.message);
      results.push({ name: file.originalname, status: "error", message: "Processing failed" });
    }
  }

  res.json({ 
    message: results.every(r => r.status === "success") ? "All files synced." : "Completed with some errors.",
    results,
    files: Array.from(indexedFiles)
  });
});

app.post("/api/chat", async (req, res) => {
  const { message, history = [] } = req.body;

  if (documentStore.length === 0) {
    return res.json({ text: "I don't have any documents to search from. Please upload your thesis files (PDF, DOCX, TXT) first using the upload button." });
  }

  try {
    const ai = getAI();
    
    // Improved Retrieval
    const queryWords = message.toLowerCase()
      .replace(/[^\w\s]/g, '')
      .split(/\s+/)
      .filter((w: string) => w.length > 2);

    let context = "";
    const totalChars = documentStore.reduce((acc, chunk) => acc + chunk.text.length, 0);
    
    if (totalChars < 40000) {
      context = documentStore.map(c => `[Source: ${c.source}] ${c.text}`).join("\n\n");
    } else {
      const scoredChunks = documentStore.map(chunk => {
        const textLower = chunk.text.toLowerCase();
        let score = 0;
        queryWords.forEach((word: string) => {
          if (textLower.includes(word)) score += 1;
        });
        return { chunk, score };
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 15);

      context = scoredChunks.map(item => `[Source: ${item.chunk.source}] ${item.chunk.text}`).join("\n\n");
    }

    if (!context && queryWords.length > 0) {
      const uniqueWords = queryWords.sort((a: string, b: string) => a.length - b.length).slice(-3);
      const fallbackChunks = documentStore
        .filter(chunk => uniqueWords.some((w: string) => chunk.text.toLowerCase().includes(w)))
        .slice(0, 5);
      context = fallbackChunks.map(c => `[Source: ${c.source}] ${c.text}`).join("\n\n");
    }

    const systemInstruction = `
      You are an expert research assistant for the project: "Federated Learning for Health Outbreak Detection Using Multi-Source Data".
      Your primary goal is to help the user with their thesis, research, and analysis based on the uploaded documents.
      
      CONTEXT FROM UPLOADED DOCUMENTS:
      ---
      ${context || "No specific matches found in documents, but I will try to answer from general knowledge if it aligns with the project theme."}
      ---

      INSTRUCTIONS:
      1. Use the provided CONTEXT to answer the user's question accurately.
      2. If the answer is in the context, cite the source file name (e.g., "As mentioned in Thesis_Draft.pdf...").
      3. If the context is empty or doesn't contain the answer, but the question is about Federated Learning or health outbreaks, use your general expertise but specify that this is general knowledge and not from their specific documents.
      4. If the question is completely irrelevant to the thesis or uploaded files, politely steer them back.
      5. Keep responses academic, helpful, and insightful.
      6. Use Markdown for clarity (bolding, lists, etc).
    `;

    const response = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      config: {
        systemInstruction,
      },
      contents: [
        ...(history || []).map((m: any) => ({
          role: m.role === "user" ? "user" : "model",
          parts: [{ text: m.content }],
        })),
        { role: "user", parts: [{ text: message }] }
      ].slice(-11), // Keep history manageable
    });

    res.json({ text: response.text });

  } catch (error: any) {
    console.error("Chat error:", error);
    res.status(500).json({ error: `AI service error: ${error.message}` });
  }
});

// Reset store
app.post("/api/reset", authenticateAdmin, (req, res) => {
  documentStore.length = 0;
  res.json({ message: "Store cleared" });
});

app.post("/api/login", (req, res) => {
  const { email, password } = req.body;
  if (email === "admin" && password === "admin") {
    return res.json({ token: "static-admin-token", user: { email: "admin" } });
  }
  res.status(401).json({ error: "Invalid credentials" });
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
}

startServer();
