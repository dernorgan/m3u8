const form = document.getElementById('room-form');
const videoUrlInput = document.getElementById('video-url');
const submitButton = form.querySelector('button[type="submit"]');
const errorMessage = document.getElementById('error-message');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorMessage.textContent = '';
  submitButton.disabled = true;
  submitButton.textContent = 'Creating room…';

  try {
    const response = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoUrl: videoUrlInput.value.trim() }),
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error || 'Unable to create the room.');
    }

    window.location.href = `/room/${payload.roomId}`;
  } catch (error) {
    errorMessage.textContent = error.message;
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = 'Create room';
  }
});
