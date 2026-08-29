import dotenv from "dotenv";
import connectDB from "./config/db.js";
import Elector from "./models/Elector.js";

dotenv.config();

const seedElectors = async () => {
    try {
        await connectDB();

        await Elector.deleteMany({});

        const electors = [
            {
                epic: "ABC1234567",
                name: "Aarav Sharma",
                dateOfBirth: new Date("2001-04-15"),
                age: 25,
                gender: "Male",
                state: "Himachal Pradesh",
                district: "Mandi",
                assemblyConstituency: "Mandi",
                partNumber: "42",
                pollingStation: "Government Senior Secondary School, Mandi",
                photoUrl: null,
                isActive: true
            },

            {
                epic: "DEF7654321",
                name: "Ananya Verma",
                dateOfBirth: new Date("1998-09-22"),
                age: 27,
                gender: "Female",
                state: "Punjab",
                district: "Ludhiana",
                assemblyConstituency: "Ludhiana South",
                partNumber: "18",
                pollingStation: "Government Girls Senior Secondary School, Ludhiana",
                photoUrl: null,
                isActive: true
            },

            {
                epic: "GHI2468135",
                name: "Rohan Mehta",
                dateOfBirth: new Date("2003-01-08"),
                age: 23,
                gender: "Male",
                state: "Haryana",
                district: "Gurugram",
                assemblyConstituency: "Gurugram",
                partNumber: "27",
                pollingStation: "Government Model Senior Secondary School, Gurugram",
                photoUrl: null,
                isActive: true
            },

            {
                epic: "JKL9753186",
                name: "Meera Kapoor",
                dateOfBirth: new Date("1995-12-03"),
                age: 30,
                gender: "Female",
                state: "Delhi",
                district: "South Delhi",
                assemblyConstituency: "Greater Kailash",
                partNumber: "11",
                pollingStation: "Government Co-Educational Senior Secondary School, Delhi",
                photoUrl: null,
                isActive: true
            },

            {
                epic: "MNO1357924",
                name: "Kabir Singh",
                dateOfBirth: new Date("2000-06-19"),
                age: 26,
                gender: "Male",
                state: "Himachal Pradesh",
                district: "Shimla",
                assemblyConstituency: "Shimla",
                partNumber: "33",
                pollingStation: "Government Senior Secondary School, Shimla",
                photoUrl: null,
                isActive: true
            }
        ];

        const inserted = await Elector.insertMany(electors);

        console.log(`${inserted.length} synthetic electors inserted.`);

        process.exit(0);

    } catch (error) {
        console.error("Seeding failed:", error.message);
        process.exit(1);
    }
};

seedElectors();