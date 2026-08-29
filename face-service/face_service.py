import face_recognition
import numpy as np


def create_encoding(image_path):
    """
    Create a face embedding from a reference image.
    """

    image = face_recognition.load_image_file(image_path)

    encodings = face_recognition.face_encodings(image)

    if len(encodings) == 0:
        raise ValueError("No face detected in reference image.")

    if len(encodings) > 1:
        raise ValueError(
            "Multiple faces detected in reference image."
        )

    return encodings[0]


def compare_face(reference_encoding, frame):
    """
    Compare the face in the camera frame
    against the reference face.
    """

    rgb_frame = frame[:, :, ::-1]

    locations = face_recognition.face_locations(
        rgb_frame,
        model="hog"
    )

    if len(locations) == 0:
        return {
            "face_detected": False,
            "match": False,
            "distance": None
        }

    if len(locations) > 1:
        return {
            "face_detected": True,
            "match": False,
            "distance": None,
            "error": "Multiple faces detected."
        }

    encodings = face_recognition.face_encodings(
        rgb_frame,
        locations
    )

    if not encodings:
        return {
            "face_detected": False,
            "match": False,
            "distance": None
        }

    distance = face_recognition.face_distance(
        [reference_encoding],
        encodings[0]
    )[0]

    # Lower distance = more similar
    threshold = 0.50

    match = distance <= threshold

    return {
        "face_detected": True,
        "match": bool(match),
        "distance": float(distance)
    }