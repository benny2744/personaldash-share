export async function submitTurn({ dispatch, id, text, attachments, submit }) {
  dispatch({ type: 'user.message', payload: { id, text, attachments } });
  try {
    await submit();
  } catch (error) {
    dispatch({ type: 'user.refused', payload: { id } });
    throw error;
  }
}
