import cv2
import numpy as np
import dlib
from scipy.spatial import distance as dist


PREDICTOR_PATH = "shape_predictor_68_face_landmarks.dat"

predictor = dlib.shape_predictor(PREDICTOR_PATH)


LEFT_EYE = list(range(42, 48))
RIGHT_EYE = list(range(36, 42))


def eye_aspect_ratio(eye):

    vertical_1 = dist.euclidean(
        eye[1],
        eye[5]
    )

    vertical_2 = dist.euclidean(
        eye[2],
        eye[4]
    )

    horizontal = dist.euclidean(
        eye[0],
        eye[3]
    )

    ear = (
        vertical_1 + vertical_2
    ) / (2.0 * horizontal)

    return ear


def calculate_blink(frame):

    gray = cv2.cvtColor(
        frame,
        cv2.COLOR_BGR2GRAY
    )

    detector = dlib.get_frontal_face_detector()

    faces = detector(gray, 0)

    if len(faces) != 1:
        return {
            "face_detected": False,
            "ear": None
        }

    face = faces[0]

    landmarks = predictor(
        gray,
        face
    )

    left_eye = np.array([
        [
            landmarks.part(i).x,
            landmarks.part(i).y
        ]
        for i in LEFT_EYE
    ])

    right_eye = np.array([
        [
            landmarks.part(i).x,
            landmarks.part(i).y
        ]
        for i in RIGHT_EYE
    ])

    left_ear = eye_aspect_ratio(left_eye)
    right_ear = eye_aspect_ratio(right_eye)

    ear = (
        left_ear + right_ear
    ) / 2.0

    return {
        "face_detected": True,
        "ear": float(ear)
    }