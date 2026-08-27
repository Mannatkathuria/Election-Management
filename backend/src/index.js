// require('dotenv').config({path: './env'})
import dotenv from 'dotenv'
dotenv.config({path: './.env'})

import connectDB from './db/index.js'
import express from 'express'
import app from './app.js'

// const app = express()

connectDB()
.then(() => {
    app.listen(process.env.PORT || 8000, () => {
        console.log(`Server runnning at ${process.env.PORT}`)
    })
})
.catch((err) => {
    console.log("MONGO DB CONNECTION FAILED", err)
})
