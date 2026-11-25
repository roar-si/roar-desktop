package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
)

// notifySignals cancels ctx when the process is asked to stop from the console.
// It returns a function that stops listening, so a command that returns does
// not leave a goroutine behind. A service manager does not use this path: it
// delivers the stop request through its own channel, which is why the handler
// in service_mode_windows.go cancels the same context instead.
func notifySignals(cancel context.CancelFunc, logger *slog.Logger) func() {
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	finished := make(chan struct{})
	go func() {
		select {
		case received := <-signals:
			logger.Info("prowl: stopping", "signal", received.String())
			cancel()
		case <-finished:
		}
	}()
	return func() {
		signal.Stop(signals)
		close(finished)
	}
}
