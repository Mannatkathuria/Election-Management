// api/index.js
import app from "../src/app.js";
import connectDB from "../db/index.js";

await connectDB();

export default app;