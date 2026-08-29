import dotenv from "dotenv";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";

import connectDB from "./src/config/db.js";
import electorRoutes from "./src/routes/elector.routes.js";
import router from "./src/routes/verification.routes.js";

dotenv.config();



const app = express();

const PORT = process.env.PORT || 8000;

// Database
connectDB();

// Middleware
app.use(
    cors({
        origin: "http://localhost:5173",
        credentials: true
    })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use("/api/v1/electors", electorRoutes);
app.use("/api/v1/verification", router);

// Health check
app.get("/api/v1/health", (req, res) => {
    res.status(200).json({
        success: true,
        message: "Election Management API is running"
    });
});

// Start server
app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});