import express from "express";
import axios from "axios";

const router = express.Router();

router.post("/face", async (req, res) => {
    try {
        console.log("➡️ Face request received");

        const response = await axios.post(
            "http://localhost:5000/verify",
            req.body
        );

        console.log("⬅️ Python response:", response.data);

        res.json(response.data);

    } catch (error) {
        console.error(
            "Face service error:",
            error.response?.data || error.message
        );

        res.status(500).json({
            success: false,
            message: "Face verification service unavailable."
        });
    }
});

export default router;