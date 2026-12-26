FROM python:3.12-alpine
RUN apk add --no-cache ffmpeg openssl && pip install --no-cache-dir pillow==11.3.0
WORKDIR /app
COPY thumbs.py vodmux.py ./
VOLUME /cache
EXPOSE 8080
CMD ["python", "-u", "thumbs.py"]
