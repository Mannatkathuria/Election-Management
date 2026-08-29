from flask import Flask, request, jsonify
from flask_cors import CORS

app = Flask(__name__)
CORS(app)


@app.get("/health")
def health():

    return jsonify({
        "success": True,
        "service": "face-service",
        "status": "running"
    })


@app.post("/verify")
def verify():

    try:

        data = request.json

        print("Verification request received")

        # We'll implement the actual frame processing next.

        return jsonify({
            "success": True,
            "faceDetected": True,
            "faceMatch": True,
            "liveness": True,
            "verified": True
        })

    except Exception as error:

        print(error)

        return jsonify({
            "success": False,
            "message": str(error)
        }), 500


if __name__ == "__main__":

    app.run(
        host="0.0.0.0",
        port=5000,
        debug=True
    )