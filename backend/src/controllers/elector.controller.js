import Elector from "../models/Elector.js";

export const searchElector = async (req, res) => {
    try {
        const {
            method,
            epic,
            name,
            state,
            district,
            assemblyConstituency,
            mobile
        } = req.body;

        let elector;

        // EPIC search
        if (method === "epic") {
            if (!epic) {
                return res.status(400).json({
                    success: false,
                    message: "EPIC number is required."
                });
            }

            elector = await Elector.findOne({
                epic: epic.trim().toUpperCase(),
                isActive: true
            });
        }

        // Personal-details search
        else if (method === "details") {
            if (!name || !state) {
                return res.status(400).json({
                    success: false,
                    message: "Name and State/UT are required."
                });
            }

            elector = await Elector.findOne({
                name: name.trim(),
                state: state.trim(),
                ...(district && {
                    district: district.trim()
                }),
                ...(assemblyConstituency && {
                    assemblyConstituency:
                        assemblyConstituency.trim()
                }),
                isActive: true
            });
        }

        // Mobile search
        else if (method === "mobile") {
            /*
             * We are intentionally not implementing mobile lookup
             * until we establish what authorised electoral service
             * will support it.
             */

            return res.status(501).json({
                success: false,
                message:
                    "Mobile-number lookup is not currently available."
            });
        }

        else {
            return res.status(400).json({
                success: false,
                message: "Invalid search method."
            });
        }

        if (!elector) {
            return res.status(404).json({
                success: false,
                message:
                    "No matching electoral record was found."
            });
        }

        return res.status(200).json({
            success: true,
            message: "Electoral record found.",
            data: elector
        });

    } catch (error) {
        console.error("Elector search error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to search electoral records."
        });
    }
};