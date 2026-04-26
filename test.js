// Security test payload
function unsafeInput(userInput) {
  return eval(userInput); // volontairement dangereux pour test
}
