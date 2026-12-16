export const GO_DRIVER_FILE = 'agon_driver_test.go';
export const GO_RULE_FILE = 'agon_rule_test.go';

/** The same protocol as every driver. A panic below `modulePath` is one of the tested code. All names start with `agon`, because it is compiled into the package under test. Generics are avoided for modules with an old Go version. */
export const goDriver = (packageName: string, modulePath: string): string => String.raw`package ${packageName}

import (
	agonbufio "bufio"
	agonbase64 "encoding/base64"
	agonjson "encoding/json"
	agonfmt "fmt"
	agonbig "math/big"
	agonos "os"
	agonpath "path/filepath"
	agonruntime "runtime"
	agonstrconv "strconv"
	agonstrings "strings"
	agonsync "sync"
	agontesting "testing"
)

const agonMaxText = 4000
const agonModule = ${JSON.stringify(`${modulePath}/`)}

type agonStep struct {
	name string
	when func(raw interface{}) bool
	run  func(raw interface{})
}

type agonRequest struct {
	Do    string      ${'`'}json:"do"${'`'}
	Step  int         ${'`'}json:"step"${'`'}
	Value interface{} ${'`'}json:"value"${'`'}
}

type agonAnswer struct {
	Is       string ${'`'}json:"is"${'`'}
	Code     string ${'`'}json:"code"${'`'}
	Expected string ${'`'}json:"expected"${'`'}
	Actual   string ${'`'}json:"actual"${'`'}
	Message  string ${'`'}json:"message"${'`'}
}

type agonStop struct{}
type agonNotApplicable struct{}

var agonState *breakState
var agonTmp string
var agonKept map[string][]interface{}
var agonStepName string
var agonFailure *agonAnswer

func agonShown(value interface{}) (text string) {
	defer func() {
		if recover() != nil {
			text = "a value that cannot be shown"
		}
	}()
	switch known := value.(type) {
	case string:
		text = agonstrconv.Quote(known)
	case error:
		text = known.Error()
	case []byte:
		text = agonstrconv.Quote(string(known))
	default:
		text = agonfmt.Sprintf("%#v", value)
	}
	if len(text) > agonMaxText {
		text = text[:agonMaxText]
	}
	return text
}

func agonFail(code string, details ...interface{}) {
	if agonFailure == nil {
		agonFailure = &agonAnswer{Is: "fail", Code: code}
		if len(details) > 0 {
			agonFailure.Expected = agonShown(details[0])
		}
		if len(details) > 1 {
			agonFailure.Actual = agonShown(details[1])
		}
	}
	panic(agonStop{})
}

func agonKeep(value interface{}) {
	agonKept[agonStepName] = append(agonKept[agonStepName], value)
}

func agonInt(raw interface{}) int {
	value, err := agonstrconv.Atoi(agonBig(raw).String())
	if err != nil {
		panic(err)
	}
	return value
}

func agonUint64(raw interface{}) uint64 { return agonBig(raw).Uint64() }

func agonBig(raw interface{}) *agonbig.Int {
	text := ""
	if tagged, ok := raw.(map[string]interface{}); ok {
		text = tagged["$int"].(string)
	} else {
		text = raw.(agonjson.Number).String()
	}
	value, ok := new(agonbig.Int).SetString(text, 10)
	if !ok {
		panic("not a whole number: " + text)
	}
	return value
}

func agonFloat(raw interface{}) float64 {
	value, err := agonstrconv.ParseFloat(raw.(map[string]interface{})["$float"].(string), 64)
	if err != nil {
		panic(err)
	}
	return value
}

func agonBytes(raw interface{}) []byte {
	value, err := agonbase64.StdEncoding.DecodeString(raw.(map[string]interface{})["$bytes"].(string))
	if err != nil {
		panic(err)
	}
	return value
}

func agonResult(raw interface{}) interface{} {
	reference := raw.(map[string]interface{})["$result"].([]interface{})
	known := agonKept[reference[0].(string)]
	if len(known) == 0 {
		panic(agonNotApplicable{})
	}
	return known[agonInt(reference[1])%len(known)]
}

func agonAny(raw interface{}) interface{} {
	switch known := raw.(type) {
	case agonjson.Number:
		return agonInt(known)
	case map[string]interface{}:
		if _, ok := known["$float"]; ok && len(known) == 1 {
			return agonFloat(known)
		}
		if _, ok := known["$int"]; ok && len(known) == 1 {
			return agonBig(known)
		}
		if _, ok := known["$bytes"]; ok && len(known) == 1 {
			return agonBytes(known)
		}
		fields := map[string]interface{}{}
		for name, entry := range known {
			fields[name] = agonAny(entry)
		}
		return fields
	case []interface{}:
		entries := []interface{}{}
		for _, entry := range known {
			entries = append(entries, agonAny(entry))
		}
		return entries
	}
	return raw
}

func agonDescribed(reason interface{}) string {
	switch known := reason.(type) {
	case agonruntime.Error:
		return "runtime error: " + agonstrings.TrimPrefix(known.Error(), "runtime error: ")
	case error:
		return agonfmt.Sprintf("%T: %s", known, known.Error())
	}
	return "panic: " + agonfmt.Sprint(reason)
}

func agonRaisedByRule() bool {
	places := make([]uintptr, 64)
	frames := agonruntime.CallersFrames(places[:agonruntime.Callers(0, places)])
	panicking := false
	for {
		frame, more := frames.Next()
		if panicking && agonstrings.HasPrefix(frame.File, agonModule) {
			file := agonpath.Base(frame.File)
			return file == "${GO_DRIVER_FILE}" || file == "${GO_RULE_FILE}"
		}
		panicking = panicking || frame.Function == "runtime.gopanic"
		if !more {
			return true
		}
	}
}

func agonTry(action func()) (answer *agonAnswer) {
	defer func() {
		reason := recover()
		if agonFailure != nil {
			answer = agonFailure
		} else if _, ok := reason.(agonNotApplicable); ok {
			answer = &agonAnswer{Is: "no"}
		} else if reason != nil && agonRaisedByRule() {
			answer = &agonAnswer{Is: "error", Message: "its own code threw " + agonDescribed(reason)}
		} else if reason != nil {
			answer = &agonAnswer{Is: "crash", Message: agonDescribed(reason)}
		}
	}()
	action()
	return nil
}

func agonAsError(prefix string, answer *agonAnswer) *agonAnswer {
	if answer != nil && answer.Is != "no" {
		if answer.Is == "fail" {
			answer.Message = "fail() was called"
		}
		return &agonAnswer{Is: "error", Message: prefix + answer.Message}
	}
	return answer
}

var agonReached agonsync.Map

func agonReach(name string) {
	if _, known := agonReached.LoadOrStore(name, true); !known {
		if file, problem := agonos.Create(name); problem == nil {
			_ = file.Close()
		}
	}
}

func agonReset(box string, environment []string) {
	agonos.Chdir(box)
	agonos.Clearenv()
	for _, entry := range environment {
		parts := agonstrings.SplitN(entry, "=", 2)
		agonos.Setenv(parts[0], parts[1])
	}
	agonState, agonKept, agonFailure = &breakState{}, map[string][]interface{}{}, nil
	agonos.RemoveAll(agonTmp)
	if err := agonos.MkdirAll(agonTmp, 0700); err != nil {
		panic(err)
	}
	agonSetup(agonState, agonFail, agonTmp)
}

func agonHandle(request agonRequest, box string, environment []string) *agonAnswer {
	switch request.Do {
	case "reset":
		return agonAsError("", agonTry(func() { agonReset(box, environment) }))
	case "when":
		holds := false
		if answer := agonAsError("", agonTry(func() { holds = agonSteps[request.Step].when(request.Value) })); answer != nil {
			return answer
		}
		if holds {
			return &agonAnswer{Is: "yes"}
		}
		return &agonAnswer{Is: "no"}
	case "run":
		agonStepName = agonSteps[request.Step].name
		if answer := agonTry(func() { agonSteps[request.Step].run(request.Value) }); answer != nil {
			return answer
		}
		answer := agonTry(func() { agonCheck(agonState, agonFail, agonTmp) })
		if answer != nil && answer.Is == "fail" {
			return answer
		}
		return agonAsError("check: ", answer)
	}
	agonFailure = nil
	answer := agonAsError("", agonTry(func() { agonTeardown(agonState, agonFail, agonTmp) }))
	agonos.Chdir(box)
	agonos.RemoveAll(agonTmp)
	return answer
}

func TestMain(_ *agontesting.M) {
	box, _ := agonos.Getwd()
	agonTmp = agonpath.Join(box, "tmp", "example")
	environment := agonos.Environ()
	requests, answers := agonjson.NewDecoder(agonbufio.NewReader(agonos.Stdin)), agonjson.NewEncoder(agonos.Stdout)
	requests.UseNumber()
	nothing, err := agonos.OpenFile(agonos.DevNull, agonos.O_RDWR, 0)
	if err != nil {
		panic(err)
	}
	agonos.Stdin, agonos.Stdout = nothing, nothing
	answers.Encode(agonAnswer{Is: "ready"})
	for {
		var request agonRequest
		if requests.Decode(&request) != nil {
			agonos.Exit(0)
		}
		answer := agonHandle(request, box, environment)
		if answer == nil {
			answer = &agonAnswer{Is: "done"}
		}
		answers.Encode(answer)
	}
}
`;
