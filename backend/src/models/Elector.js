import mongoose from "mongoose";

const electorSchema = new mongoose.Schema(
    {
        epic: {
            type: String,
            required: true,
            unique: true,
            uppercase: true,
            trim: true
        },

        name: {
            type: String,
            required: true,
            trim: true
        },

        dateOfBirth: {
            type: Date
        },

        age: {
            type: Number
        },

        gender: {
            type: String,
            enum: ["Male", "Female", "Other"]
        },

        state: {
            type: String,
            required: true,
            trim: true
        },

        district: {
            type: String,
            required: true,
            trim: true
        },

        assemblyConstituency: {
            type: String,
            required: true,
            trim: true
        },

        partNumber: {
            type: String,
            required: true,
            trim: true
        },

        pollingStation: {
            type: String,
            required: true,
            trim: true
        },

        photoUrl: {
            type: String,
            default: null
        },

        isActive: {
            type: Boolean,
            default: true
        }
    },
    {
        timestamps: true
    }
);

const Elector = mongoose.model("Elector", electorSchema);

export default Elector;