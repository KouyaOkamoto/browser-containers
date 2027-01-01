# open の代わりに、build -t notes と run -v notes:/data notes で動かすこともできる
FROM python
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY main.py .
RUN mkdir -p /data
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
