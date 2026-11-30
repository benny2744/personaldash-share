FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# Fixed upstream model archive. Verify before extracting it into the image.
ADD https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip /tmp/report-picker.zip
RUN echo "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498  /tmp/report-picker.zip" | sha256sum -c - \
    && python -m zipfile -e /tmp/report-picker.zip /app/models \
    && rm /tmp/report-picker.zip

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app

ENV PORT=3015 \
    HOST=0.0.0.0

EXPOSE 3015

USER nobody

CMD ["sh", "-c", "uvicorn app.main:app --host ${HOST} --port ${PORT} --ws websockets --ws-ping-interval 20 --ws-ping-timeout 90 --log-level info"]